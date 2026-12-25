import { TokenBuckets } from '../../mcp/http/rate-limit.js';
import type { AuditEntry } from '../audit-log.js';

/**
 * Audit records for refused requests (docs/system/self-hosted-cloud.md §2.4,
 * §2.6). Anything on a machine can repeat a refused request as fast as it
 * likes, so each source gets a burst of records of each kind and then one a
 * second. What is past that is counted, and the count goes on the chain within
 * a minute, with the first of the refusals it stands for. The kinds have their
 * own budgets, so a flood of bad paths does not hide a refused GitHub write.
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

  /** `source`: who to hold to the budget (a machine, a workspace, else a peer address). */
  record(source: string, event: string, data: AuditEntry['data']): void {
    const key = `${event} ${source}`;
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
