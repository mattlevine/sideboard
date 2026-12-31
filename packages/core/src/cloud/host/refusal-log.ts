import { TokenBuckets } from '../../mcp/http/rate-limit.js';
import type { AuditEntry } from '../audit-log.js';

/**
 * Audit records for refused requests (docs/system/self-hosted-cloud.md §2.4,
 * §2.6). Anything on a machine can repeat a refused request as fast as it
 * likes, so each source gets a burst of records and then one a second. What is
 * past that is counted, and the count goes on the chain within a minute with
 * the first over-budget refusal's details and up to {@link MAX_TARGETS}
 * distinct targets it stood for.
 *
 * A refused attempt to change something (a push, a GitHub write or merge, a
 * destructive MCP tool), made with this launch's own credential, has a budget
 * of its own: cheap refusals cannot spend its room, and a flood of refused
 * writes cannot spend theirs. What is shut out before the request is known to
 * be this launch's (another host, a path that is not plain, a credential it
 * was not given) is cheap, whatever its method.
 */

export const REFUSAL_BURST = 200;
export const REFUSALS_PER_MINUTE = 60;
/** Distinct targets a count names; the rest are counted in `notListed`. */
export const MAX_TARGETS = 20;
const REPORT_MS = 60_000;

type Held = { source: string; count: number; since: number; event: string; data: AuditEntry['data']; targets: string[]; notListed: number };

export type RefusalClass = { kind?: string; write?: boolean; target?: string };

export class RefusalLog {
  private readonly budget = new TokenBuckets(REFUSALS_PER_MINUTE, REFUSAL_BURST);
  private readonly held = new Map<string, Held>();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly audit: (event: string, data: AuditEntry['data']) => void,
    private readonly now: () => number,
    /** Told of every refusal, within its budget or not. */
    private readonly seen: (event: string, data: AuditEntry['data']) => void = () => {},
  ) {}

  /**
   * `source`: who to hold to the budget (a machine, a workspace, else a peer address).
   * `kind`: refusals of one event with their own budget (an MCP outcome).
   * `write`: an attempt to change something, with a budget apart from the cheap ones.
   * `target`: what it was for (method and path, server and tool), listed in a count.
   */
  record(source: string, event: string, data: AuditEntry['data'], opts: RefusalClass = {}): void {
    this.seen(event, data);
    const key = `${opts.write ? 'write' : 'cheap'} ${event} ${opts.kind ?? ''} ${source}`;
    if (this.budget.take(key, this.now()) === 0) return this.audit(event, data);
    let held = this.held.get(key);
    if (!held) this.held.set(key, (held = { source, count: 0, since: this.now(), event, data, targets: [], notListed: 0 }));
    held.count += 1;
    if (opts.target !== undefined && !held.targets.includes(opts.target)) {
      if (held.targets.length < MAX_TARGETS) held.targets.push(opts.target);
      else held.notListed += 1;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => this.report(), REPORT_MS);
      this.timer.unref?.();
    }
  }

  /** Put the counts on the chain. */
  report(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    for (const { source, count, since, event, data, targets, notListed } of this.held.values()) {
      this.audit('refusals-not-recorded', { ...data, source, count, since, first: event, ...(targets.length > 0 ? { targets, notListed } : {}) });
    }
    this.held.clear();
  }

  close(): void {
    this.report();
  }
}
