import { TokenBuckets } from '../../mcp/http/rate-limit.js';
import type { AuditEntry } from '../audit-log.js';

/**
 * Audit records for refused requests (docs/system/self-hosted-cloud.md §2.4,
 * §2.6). Anything on a machine can repeat a refused request as fast as it
 * likes, so each source gets a burst of records of each kind and then one a
 * second. What is past that is counted, and the count goes on the chain within
 * a minute with only the first over-budget refusal's details, so a flood can
 * blur what came after it.
 *
 * A refused attempt to change something (a push, a GitHub write or merge, a
 * destructive MCP tool) is therefore never budgeted: it is always recorded in
 * full. Cheap refusals cannot spend its room. The disk cap (audit-store.ts)
 * still bounds what a flood of them adds.
 */

export const REFUSAL_BURST = 200;
export const REFUSALS_PER_MINUTE = 60;
const REPORT_MS = 60_000;

type Held = { source: string; count: number; since: number; event: string; data: AuditEntry['data'] };

export class RefusalLog {
  private readonly budget = new TokenBuckets(REFUSALS_PER_MINUTE, REFUSAL_BURST);
  private readonly held = new Map<string, Held>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly audit: (event: string, data: AuditEntry['data']) => void,
    private readonly now: () => number,
  ) {}

  /**
   * `source`: who to hold to the budget (a machine, a workspace, else a peer address).
   * `kind`: refusals of one event with their own budget (an MCP outcome).
   * `write`: an attempt to change something, recorded in full whatever the budget.
   */
  record(source: string, event: string, data: AuditEntry['data'], opts: { kind?: string; write?: boolean } = {}): void {
    if (opts.write) return this.audit(event, data);
    const key = `${event} ${opts.kind ?? ''} ${source}`;
    if (this.budget.take(key, this.now()) === 0) return this.audit(event, data);
    const held = this.held.get(key);
    if (held) held.count += 1;
    else this.held.set(key, { source, count: 1, since: this.now(), event, data });
    if (!this.timer) {
      this.timer = setTimeout(() => this.report(), REPORT_MS);
      this.timer.unref?.();
    }
  }

  /** Put the counts on the chain. */
  report(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const { source, count, since, event, data } of this.held.values()) {
      this.audit('refusals-not-recorded', { ...data, source, count, since, first: event });
    }
    this.held.clear();
  }

  close(): void {
    this.report();
  }
}
