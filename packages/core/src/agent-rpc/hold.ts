/**
 * Deadline helpers for held calls (`job.wait`, `turn.wait`). A held call must
 * return at its deadline even when the work under it runs late: a waiter that
 * ignores its slice, an event loop that stalled, or a reply that never
 * arrives. Light on imports — the Claude runner and Cursor hook load this.
 */
import { withEarlierFirst } from '../agents/job-wait-result.js';
import { capJobLogDelta, jobLinesRead, type WaitForJobResult } from '../mcp/wait-for-job.js';
import type { WaitForTurnToolResult } from '../mcp/wait-for-turn.js';

/** What `withDeadline` resolves to when `pending` missed the deadline. */
export const LATE = Symbol('late');

/**
 * Resolve with `pending`, or with `LATE` once `ms` passes. A rejection from
 * `pending` before the deadline still rejects; one after it is dropped.
 */
export async function withDeadline<T>(pending: Promise<T>, ms: number): Promise<T | typeof LATE> {
  pending.catch(() => undefined);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<typeof LATE>((resolve) => {
        timer = setTimeout(() => resolve(LATE), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Loop `slice` until a result is no longer `stillRunning` or `holdMs` passes.
 * Each slice gets at most the remaining time, and the loop stops waiting for a
 * slice at the deadline. A slice still running then is handed to `onLate`.
 * Returns the last result, or undefined when no slice finished in time.
 */
export async function holdUntilDone<T extends { stillRunning: boolean }>(opts: {
  holdMs: number;
  sliceMs: number;
  slice: (timeoutMs: number) => Promise<T>;
  onProgress: (result: T) => void;
  onLate?: (pending: Promise<T>) => void;
  /** Also end the hold after a slice once this holds (the caller has news: `wait-inbox.ts`). */
  done?: () => boolean;
}): Promise<T | undefined> {
  const deadline = Date.now() + opts.holdMs;
  let last: T | undefined;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return last;
    const pending = opts.slice(Math.min(opts.sliceMs, remaining));
    const result = await withDeadline(pending, remaining);
    if (result === LATE) {
      opts.onLate?.(pending);
      return last;
    }
    last = result;
    if (!last.stillRunning || opts.done?.()) return last;
    opts.onProgress(last);
  }
}

/**
 * `earlier`: what a hold's slices read before the reply's own, capped like any
 * job delta. Each slice moves the log cursor, so no later read returns them.
 * `delta` and `progress` stay the last slice's: the log pane reads those.
 */
export function withEarlierLines(slices: WaitForJobResult[], reply: WaitForJobResult): WaitForJobResult {
  const lines = slices
    .filter((slice) => slice !== reply)
    .flatMap((slice) => jobLinesRead.get(slice) ?? (slice.delta ? slice.delta.split('\n') : []));
  return lines.length ? withEarlierFirst(reply, capJobLogDelta(lines.join('\n'))) : reply;
}

function textOf(result: unknown, key: 'delta' | 'earlier'): string | undefined {
  if (!result || typeof result !== 'object') return undefined;
  const text = (result as Record<string, unknown>)[key];
  return typeof text === 'string' ? text : undefined;
}

/** Two runs of job lines, oldest first, capped like any job delta. */
function joinDeltas(older: string | undefined, newer: string | undefined): string {
  return older && newer ? capJobLogDelta(`${older}\n${newer}`) : older || newer || '';
}

/**
 * Log lines a late `job.wait` read after its caller stopped listening. The
 * waiter advances the job's log cursor, so without this those lines would
 * never reach the model. The next wait for the same job returns them first.
 */
export class LateJobDeltas {
  private readonly carried = new Map<string, { delta: string; earlier: string }>();
  /** Late replies not landed yet, per job. */
  private readonly awaited = new Map<string, number>();

  /**
   * An agent can abandon a job and never wait on it again, so the oldest
   * entry is dropped past `maxJobs`. Each entry is two capped deltas (≤4k each).
   */
  constructor(private readonly maxJobs = 32) {}

  keep(key: string, pending: Promise<unknown>): void {
    this.awaited.set(key, (this.awaited.get(key) ?? 0) + 1);
    const landed = () => {
      const left = (this.awaited.get(key) ?? 1) - 1;
      if (left) this.awaited.set(key, left);
      else this.awaited.delete(key);
    };
    pending.then(
      (result) => {
        landed();
        const delta = textOf(result, 'delta');
        const earlier = textOf(result, 'earlier');
        if (!delta && !earlier) return;
        const prev = this.carried.get(key);
        // Re-insert so the map's order is least recently carried first.
        this.carried.delete(key);
        this.carried.set(key, {
          delta: joinDeltas(prev?.delta, delta),
          earlier: joinDeltas(prev?.earlier, earlier),
        });
        for (const oldest of this.carried.keys()) {
          if (this.carried.size <= this.maxJobs) break;
          this.carried.delete(oldest);
        }
      },
      landed,
    );
  }

  /** Lines for the job are carried, or a late reply that may hold some is still out. */
  owes(key: string): boolean {
    return this.carried.has(key) || this.awaited.has(key);
  }

  /**
   * Prepend carried lines to `result.delta` and `result.earlier` (capped like
   * any job delta) and forget them. A result without a string delta passes through.
   */
  get size(): number {
    return this.carried.size;
  }

  merge<T>(key: string, result: T): T {
    const delta = textOf(result, 'delta');
    const carried = this.carried.get(key);
    if (delta === undefined || !carried) return result;
    this.carried.delete(key);
    const earlier = joinDeltas(carried.earlier, textOf(result, 'earlier'));
    const merged = { ...result, delta: joinDeltas(carried.delta, delta) };
    return earlier ? withEarlierFirst(merged as T & object, earlier) : merged;
  }
}

export function holdElapsedJobResult(id: string): WaitForJobResult {
  return {
    stillRunning: true,
    ok: false,
    failed: false,
    status: 'running',
    id,
    delta: '',
    progress: 'Job still running after max hold. Call wait_for_job again.',
    hint: 'The hold ended before the job finished. Call wait_for_job again — do not assume success.',
  };
}

/**
 * A second `wait_for_job` on a job while the first still holds (one batch of
 * calls). It returns at once and reads no log lines: the holding call has them.
 */
export function alreadyWaitingJobResult(id: string): WaitForJobResult {
  return {
    stillRunning: true,
    ok: false,
    failed: false,
    status: 'running',
    duplicate: true,
    id,
    delta: '',
    progress: 'Another wait_for_job call is already waiting on this job.',
    hint: 'Wait once: that other call returns the result and new output. Do not batch wait_for_job; call it again only if that call returns stillRunning.',
  };
}

export function holdElapsedTurnResult(ref: string): WaitForTurnToolResult {
  return {
    id: ref,
    status: 'running',
    taskState: 'working',
    text: '',
    lastError: null,
    stillRunning: true,
    progress: null,
    lastActivityAt: null,
    usage: null,
    hint: 'Child is still working after max hold. Call wait_for_turn again. Do not send_to_chat a check-in (that steers / interrupts).',
    incomplete: false,
    blockedReason: null,
    blockedSource: null,
    failureClass: null,
  };
}
