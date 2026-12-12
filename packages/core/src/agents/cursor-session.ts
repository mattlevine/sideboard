/**
 * Cursor SDK session recovery helpers (testable without spawning the runner).
 */
import { looksLikeCursorStreamCutOff } from './error-detail.js';

export function cursorErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message.trim();
  return String(err).trim();
}

/**
 * SDK conflict when a follow-up send hits a run that has not exited.
 * Local store: `Agent … already has active run`.
 * Cloud API: `AgentBusyError` / `[agent_busy] agent still running`.
 */
export function isAgentBusyError(err: unknown): boolean {
  const name = err instanceof Error ? err.name : '';
  if (name === 'AgentBusyError') return true;
  const message = cursorErrorMessage(err);
  return (
    /already has active run/i.test(message) ||
    /agent still running/i.test(message) ||
    /\[agent_busy\]/i.test(message)
  );
}

/** Pause after cancelling a stale run so the next send is not rejected again. */
export const CURSOR_BUSY_RETRY_DELAY_MS = 400;

/**
 * True when resume (or a cwd-reused create) cannot continue this agent id.
 * Sideboard should start a fresh `Agent.create` instead of failing the turn.
 */
export function isUnresumableCursorSession(err: unknown): boolean {
  const name = err instanceof Error ? err.name : '';
  if (name === 'AgentNotFoundError') return true;
  const lower = cursorErrorMessage(err).toLowerCase();
  if (!lower) return false;
  return (
    /corrupt local agent checkpoint/.test(lower) ||
    /missing root blob/.test(lower) ||
    /\bagent\s+agent-[\w-]+\s+not found\b/.test(lower) ||
    // Shared JSONL last-write-wins: `Run run-… not found for agent agent-…`
    /\brun\s+run-[\w-]+\s+not found for agent\b/.test(lower) ||
    /cannot resume/.test(lower)
  );
}

export function cursorSessionRecoveryMessage(err: unknown, agentId?: string | null): string {
  const detail = cursorErrorMessage(err) || 'unresumable session';
  const id = (agentId ?? '').trim();
  if (id) {
    return `Cursor agent ${id} is unresumable (${detail}) — starting a new session`;
  }
  return `Cursor session is unresumable (${detail}) — starting a new session`;
}

/**
 * SDK `CursorAgentError.isRetryable` — usually a transient create/resume/send
 * transport failure (`Network request failed`). Do not treat auth/credits as
 * retryable even if the message mentions "network".
 */
export function isRetryableCursorTransportError(err: unknown): boolean {
  if (looksLikeNonRetryableCursorFailure(cursorErrorMessage(err))) return false;
  if (
    err &&
    typeof err === 'object' &&
    'isRetryable' in err &&
    (err as { isRetryable?: unknown }).isRetryable === true
  ) {
    return true;
  }
  const message = cursorErrorMessage(err);
  return /network request failed/i.test(message) || looksLikeCursorStreamCutOff(message);
}

function looksLikeNonRetryableCursorFailure(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    /invalid (?:user )?api key|not logged in|not authenticated|unauthorized|credit balance|out of credits|insufficient.?quota/.test(
      lower,
    )
  );
}

export function cursorRetryableTransportMessage(err: unknown): string {
  const detail = cursorErrorMessage(err) || 'network error';
  return `Cursor hit a retryable error (${detail}) — retrying once`;
}

/** Short pause before a create/resume/send retry so a blip can clear. */
export const CURSOR_RETRYABLE_TRANSPORT_DELAY_MS = 1_500;

export async function retryOnceOnRetryableCursorError<T>(
  fn: () => Promise<T>,
  onRetry?: (err: unknown) => void,
  delayMs = CURSOR_RETRYABLE_TRANSPORT_DELAY_MS,
): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (!isRetryableCursorTransportError(err)) throw err;
    onRetry?.(err);
    if (delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
    return fn();
  }
}

/**
 * Local SDK `send()` does not throw `agent_busy`. A previous runner that died
 * leaves a persisted RUNNING run; `force` expires it (SDK: crashed CLI recovery).
 */
export function cursorSendOptions<M>(
  mcpServers?: M,
  mode?: 'agent' | 'plan',
): {
  local: { force: true };
  mcpServers?: M;
  mode?: 'agent' | 'plan';
} {
  const opts: { local: { force: true }; mcpServers?: M; mode?: 'agent' | 'plan' } = {
    local: { force: true },
  };
  if (mode) opts.mode = mode;
  if (mcpServers && typeof mcpServers === 'object' && Object.keys(mcpServers).length > 0) {
    opts.mcpServers = mcpServers;
  }
  return opts;
}

/**
 * Built-in `read` is replaced by the sliced custom tool. Plan mode also
 * blocks shell and file mutation on create. The local SDK has no per-command
 * approval hook, so default vs full autonomy cannot be split further.
 */
export function cursorDisallowedTools(planMode?: boolean): string[] {
  if (planMode) return ['read', 'shell', 'edit', 'write', 'delete', 'task'];
  return ['read'];
}

/**
 * SDK stall auto-retry can drop tool completions and leave the run RUNNING
 * forever. Fail the transport error instead of retrying into a silent hang.
 */
export function withCursorLocalHangGuards<T extends Record<string, unknown>>(
  local: T,
): T & { enableAgentRetries: false } {
  return { ...local, enableAgentRetries: false };
}

/**
 * Local `run.stream()` can stall after the last assistant/tool frame (work is
 * on disk, wait() never resolves). Treat idle as end-of-turn instead of hanging
 * the Sideboard runner forever. Idle after a completed tool with no follow-up
 * assistant text is a failed turn (see cursor-stream-cutoff). Long enough for a
 * quiet shell/test; short enough that wait_for_turn (10 min default) still sees
 * a result.
 */
export const CURSOR_STREAM_IDLE_MS = 180_000;

/** How often the idle guard samples the clock while the stream is silent. */
export const CURSOR_STREAM_IDLE_POLL_MS = 10_000;

/**
 * A gap this long between two polls means the process was suspended — the Mac
 * slept with the lid closed. Node's clocks and timers do not pause for sleep on
 * macOS (libuv `uv_hrtime` reads `mach_continuous_time`, so `Date.now()`,
 * `performance.now()`, and `setTimeout` all count it), so the guard cannot
 * pick a sleep-free clock. It restarts the idle count on wake instead.
 */
export const CURSOR_SLEEP_GAP_MS = 60_000;

export interface IterateUntilIdleOptions {
  /** Wall clock in ms. Tests inject a fake one. */
  now?: () => number;
  pollMs?: number;
  sleepGapMs?: number;
}

/**
 * Yield from `iterable` until it ends or stays silent for `idleMs` of awake
 * time. `activity.at` lets the caller report progress that is not a stream
 * item (onDelta, RPC progress). Time the Mac spent asleep never counts.
 */
export async function* iterateUntilIdle<T>(
  iterable: AsyncIterable<T>,
  idleMs: number,
  onIdle?: () => void,
  activity?: { at: number },
  opts: IterateUntilIdleOptions = {},
): AsyncGenerator<T> {
  const now = opts.now ?? (() => Date.now());
  const pollMs = Math.max(1, opts.pollMs ?? CURSOR_STREAM_IDLE_POLL_MS);
  const sleepGapMs = opts.sleepGapMs ?? CURSOR_SLEEP_GAP_MS;
  const iterator = iterable[Symbol.asyncIterator]();
  let idle = 0;
  let last = now();
  let seenAt = activity?.at;
  try {
    let pending = iterator.next();
    while (true) {
      const waitMs = Math.max(1, Math.min(pollMs, idleMs - idle));
      let pollTimer: ReturnType<typeof setTimeout> | undefined;
      const raced = await Promise.race([
        pending.then((result) => ({ kind: 'item' as const, result })),
        new Promise<{ kind: 'poll' }>((resolve) => {
          pollTimer = setTimeout(() => resolve({ kind: 'poll' }), waitMs);
          pollTimer.unref?.();
        }),
      ]);
      if (pollTimer) clearTimeout(pollTimer);
      if (raced.kind === 'poll') {
        const t = now();
        const gap = t - last;
        last = t;
        if (gap >= sleepGapMs) {
          // Woke from sleep: give the stream a fresh window to reconnect.
          idle = 0;
          seenAt = activity?.at;
          continue;
        }
        if (activity && activity.at !== seenAt) {
          seenAt = activity.at;
          idle = Math.min(Math.max(0, gap), Math.max(0, t - activity.at));
        } else {
          idle += Math.max(0, gap);
        }
        if (idle < idleMs) continue;
        onIdle?.();
        void iterator.return?.();
        return;
      }
      if (raced.result.done) return;
      if (activity) activity.at = now();
      yield raced.result.value;
      idle = 0;
      last = now();
      seenAt = activity?.at;
      pending = iterator.next();
    }
  } catch (err) {
    void iterator.return?.();
    throw err;
  }
}

/** macOS pipes drop the last stdout writes if we exit before they flush. */
export function exitWhenFlushed(code: number): void {
  let pending = 2;
  let exited = false;
  const finish = (): void => {
    pending -= 1;
    if (pending > 0 || exited) return;
    exited = true;
    process.exit(code);
  };
  const flush = (stream: NodeJS.WriteStream): void => {
    if (stream.writableEnded) {
      finish();
      return;
    }
    stream.write('', finish);
  };
  flush(process.stdout);
  flush(process.stderr);
  setTimeout(() => {
    if (exited) return;
    exited = true;
    process.exit(code);
  }, 1_000).unref();
}
