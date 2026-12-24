import type { EgressDecision } from './sni-proxy.js';
import type { DnsDecision } from './stub-dns.js';

type Event = { event: string; data: Record<string, unknown> };

/**
 * Keep refusals in memory until the router acknowledges them. A lost reply
 * can mean a duplicate. Bound memory during an outage and report any loss
 * when delivery resumes. Never block a DNS answer on the audit link.
 */
export class EgressAudit {
  private readonly pending: Event[] = [];
  private dropped = 0;
  private sending = false;

  constructor(private readonly post: (events: Event[]) => Promise<number>) {}

  private record(event: Event): void {
    if (this.pending.length >= 1000) this.dropped++;
    else this.pending.push(event);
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
    if (this.sending || (!this.pending.length && !this.dropped)) return;
    const dropped = this.dropped;
    const batch: Event[] = dropped ? [{ event: 'egress-audit-overflow', data: { dropped } }] : [];
    // Router limits are 50 events and 64 KiB including the JSON envelope.
    let bytes = Buffer.byteLength(JSON.stringify({ events: batch }));
    for (const event of this.pending) {
      bytes += Buffer.byteLength(JSON.stringify(event)) + 1;
      if (batch.length === 50 || bytes > 64 * 1024) break;
      batch.push(event);
    }
    this.sending = true;
    try {
      if ((await this.post(batch)) === 200) {
        this.pending.splice(0, batch.length - (dropped ? 1 : 0));
        this.dropped -= dropped;
      }
    } catch {
      // Retry on the next tick, just as for a non-200 response.
    } finally {
      this.sending = false;
    }
  }
}
