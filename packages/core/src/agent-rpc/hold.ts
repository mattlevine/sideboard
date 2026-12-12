/**
 * Deadline helpers for held calls (`job.wait`, `turn.wait`). A held call must
 * return at its deadline even when the work under it runs late: a waiter that
 * ignores its slice, an event loop that stalled, or a reply that never
 * arrives. Light on imports — the Claude runner and Cursor hook load this.
 */
import type { WaitForJobResult } from '../mcp/wait-for-job.js';
import type { WaitForTurnToolResult } from '../mcp/wait-for-turn.js';

const LATE = Symbol('late');

/**
 * Resolve with `pending`, or with `LATE` once `ms` passes. A rejection from
 * `pending` before the deadline still rejects.
 */
export async function raceDeadline<T>(
  pending: Promise<T>,
  ms: number,
): Promise<T | typeof LATE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<typeof LATE>((resolve) => {
        timer = setTimeout(() => resolve(LATE), Math.max(0, ms));
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function isLate(value: unknown): value is typeof LATE {
  return value === LATE;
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
}): Promise<T | undefined> {
  const deadline = Date.now() + opts.holdMs;
  let last: T | undefined;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return last;
    const pending = opts.slice(Math.min(opts.sliceMs, remaining));
    const raced = await raceDeadline(pending, remaining);
    if (isLate(raced)) {
      opts.onLate?.(pending);
      return last;
    }
    last = raced;
    if (!last.stillRunning) return last;
    opts.onProgress(last);
  }
}

/**
 * Log lines a late `job.wait` read after its caller stopped listening. The
 * waiter advances the job's log cursor, so without this those lines would
 * never reach the model. The next wait for the same job returns them first.
 */
export class LateJobDeltas {
  private readonly carried = new Map<string, string>();

  keep(key: string, pending: Promise<{ delta?: string }>): void {
    void pending.then(
      (result) => {
        const delta = result.delta ?? '';
        if (!delta) return;
        const prev = this.carried.get(key);
        this.carried.set(key, prev ? `${prev}\n${delta}` : delta);
      },
      () => undefined,
    );
  }

  /** Prepend carried lines to `result.delta` and forget them. */
  merge<T extends { delta: string }>(key: string, result: T): T {
    const carried = this.carried.get(key);
    if (!carried) return result;
    this.carried.delete(key);
    return { ...result, delta: result.delta ? `${carried}\n${result.delta}` : carried };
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
