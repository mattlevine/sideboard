import type { EgressDecision } from './sni-proxy.js';
import type { DnsDecision } from './stub-dns.js';

type Event = { event: string; data: Record<string, unknown> };

/**
 * What may wait for the host, counted as the records' JSON bytes: about 40,000
 * distinct DNS refusals, and 1 MiB that only connection refusals can use.
 */
const QUERY_BYTES = 4 * 1024 * 1024;
const CONNECTION_BYTES = 1024 * 1024;

/** Refusals not yet in a batch. An identical repeat adds to a count and takes no memory. */
class Backlog {
  /** A record's JSON to the number of times it happened, oldest first. */
  readonly records = new Map<string, number>();
  private bytes = 0;

  constructor(private readonly maxBytes: number) {}

  /** False when there is no room left for a new record. */
  add(event: Event): boolean {
    const key = JSON.stringify(event);
    const count = this.records.get(key);
    if (count === undefined) {
      const bytes = this.bytes + Buffer.byteLength(key);
      if (bytes > this.maxBytes) return false;
      this.bytes = bytes;
    }
    this.records.set(key, (count ?? 0) + 1);
    return true;
  }

  delete(key: string): void {
    if (this.records.delete(key)) this.bytes -= Buffer.byteLength(key);
  }
}

/**
 * Keep refusals in memory until the router acknowledges them. A lost reply
 * can mean a duplicate. Memory is bounded: past the limit, records are counted
 * and the count is delivered. Never block a DNS answer on the audit link.
 */
export class EgressAudit {
  private readonly queries = new Backlog(QUERY_BYTES);
  private readonly connections = new Backlog(CONNECTION_BYTES);
  private dropped = 0;
  /** The batch being delivered. Retried unchanged, so no count is ever split or added twice by a later repeat. */
  private unacknowledged: Event[] | null = null;
  private sending = false;

  constructor(private readonly post: (events: Event[]) => Promise<number>) {}

  private record(event: Event): void {
    const backlog = event.event === 'egress-refused' ? this.connections : this.queries;
    if (!backlog.add(event)) this.dropped++;
  }

  dns(d: DnsDecision): void {
    if (d.answer === 'sentinel' || d.answer === 'empty') return;
    this.record({ event: 'dns-refused', data: { name: d.name.slice(0, 200), type: d.type, answer: d.answer } });
  }

  egress(d: EgressDecision): void {
    if (d.allowed) return;
    this.record({ event: 'egress-refused', data: { host: d.host.slice(0, 200), port: d.port, reason: d.reason.slice(0, 300) } });
  }

  async flush(): Promise<void> {
    if (this.sending) return;
    this.sending = true;
    try {
      // Drain serially while the host keeps acknowledging batches. A failure
      // leaves that batch for the next timer tick, without a busy loop.
      for (;;) {
        const batch = this.unacknowledged ?? this.takeBatch();
        if (batch.length === 0) return;
        this.unacknowledged = batch;
        if ((await this.post(batch)) !== 200) return;
        this.unacknowledged = null;
      }
    } catch {
      // The next tick retries a disconnect just like a non-200 response.
    } finally {
      this.sending = false;
    }
  }

  private takeBatch(): Event[] {
    const batch: Event[] = this.dropped ? [{ event: 'egress-audit-overflow', data: { dropped: this.dropped } }] : [];
    this.dropped = 0;
    // Router limits are 50 events and 64 KiB including the JSON envelope.
    let bytes = Buffer.byteLength(JSON.stringify({ events: batch }));
    // Interleave to deliver connection refusals promptly without starving DNS.
    const sources = [this.connections, this.queries].map((backlog) => ({ backlog, keys: backlog.records.keys() }));
    for (let turn = 0; batch.length < 50; turn ^= 1) {
      let source = sources[turn]!;
      let next = source.keys.next();
      if (next.done) {
        source = sources[turn ^ 1]!;
        next = source.keys.next();
      }
      if (next.done) break;
      const event = JSON.parse(next.value) as Event;
      const count = source.backlog.records.get(next.value)!;
      if (count > 1) event.data.count = count;
      bytes += Buffer.byteLength(JSON.stringify(event)) + 1;
      if (bytes > 64 * 1024) break;
      batch.push(event);
      source.backlog.delete(next.value);
    }
    return batch;
  }
}
