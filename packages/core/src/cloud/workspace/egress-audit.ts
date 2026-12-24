import type { EgressDecision } from './sni-proxy.js';
import type { DnsDecision } from './stub-dns.js';

type Event = { event: string; data: Record<string, unknown> };

/**
 * Keep refusals in memory until the router acknowledges them. A lost reply
 * can mean a duplicate. Bound memory during an outage and report any loss
 * when delivery resumes. Never block a DNS answer on the audit link.
 */
export class EgressAudit {
  private readonly queries: Event[] = [];
  private readonly connections: Event[] = [];
  private dropped = 0;
  private sending = false;

  constructor(private readonly post: (events: Event[]) => Promise<number>) {}

  private record(event: Event): void {
    // Reserve one additional router batch for connections, even during a DNS flood.
    const connection = event.event === 'egress-refused';
    if (this.queries.length + this.connections.length >= (connection ? 1050 : 1000)) this.dropped++;
    else (connection ? this.connections : this.queries).push(event);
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
      // leaves that batch queued for the next timer tick, without a busy loop.
      while (this.queries.length || this.connections.length || this.dropped) {
        if (!(await this.sendBatch())) return;
      }
    } catch {
      // The next tick retries a disconnect just like a non-200 response.
    } finally {
      this.sending = false;
    }
  }

  private async sendBatch(): Promise<boolean> {
    const dropped = this.dropped;
    const batch: Event[] = dropped ? [{ event: 'egress-audit-overflow', data: { dropped } }] : [];
    // Router limits are 50 events and 64 KiB including the JSON envelope.
    let bytes = Buffer.byteLength(JSON.stringify({ events: batch }));
    // Interleave to deliver connection refusals promptly without starving DNS.
    let connections = 0;
    let queries = 0;
    while (batch.length < 50) {
      const connection = connections < this.connections.length && (connections <= queries || queries === this.queries.length);
      const event = connection ? this.connections[connections] : this.queries[queries];
      if (!event) break;
      bytes += Buffer.byteLength(JSON.stringify(event)) + 1;
      if (bytes > 64 * 1024) break;
      batch.push(event);
      if (connection) connections++;
      else queries++;
    }
    if ((await this.post(batch)) !== 200) return false;
    this.connections.splice(0, connections);
    this.queries.splice(0, queries);
    this.dropped -= dropped;
    return true;
  }
}
