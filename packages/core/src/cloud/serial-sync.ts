import { reconcilePushes, sendOp, type OutboxClient } from './client/client-outbox.js';

/**
 * The owner Mac's pushes, one at a time (S3, follow-up review of #600). Two
 * syncs in flight both drew the next version from the same recorded state,
 * so the host refused the second, and a re-scope (A → All → B) left the cloud
 * on All while the Mac showed B. Here each push waits for the one before it,
 * and a sync runs again after each acknowledgement until nothing changed
 * since: the latest configuration is what the host ends with.
 *
 * Third review: a push whose reply did not come in time is unknown, not done
 * and not failed. Nothing new is pushed until the host says what it stored
 * ({@link settlePushes}); meanwhile the sync is tried again with bounded
 * backoff, and a late reply (matched by `opId`) tries it at once.
 */
export class SerialSync {
  private chain: Promise<unknown> = Promise.resolve();
  private retry: { timer: ReturnType<typeof setTimeout>; run: () => void } | null = null;
  private retryMs = RETRY_MIN_MS;

  /** Run `task` after every task queued before it (whether that one failed or not). */
  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task, task);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** An outcome is unknown: run `sync` again later (2 s, doubling to 60 s). */
  retryLater(sync: () => void): void {
    if (this.retry) return;
    const ms = this.retryMs;
    this.retryMs = Math.min(RETRY_MAX_MS, ms * 2);
    const timer = setTimeout(() => this.fire(), ms);
    timer.unref?.();
    this.retry = { timer, run: sync };
  }

  /** Everything settled: the next unknown starts the backoff from the bottom. */
  settled(): void {
    this.retryMs = RETRY_MIN_MS;
  }

  /** A push finished (a late reply): run a waiting retry now. */
  kick(): void {
    if (this.retry) this.fire();
  }

  stop(): void {
    if (this.retry) clearTimeout(this.retry.timer);
    this.retry = null;
  }

  private fire(): void {
    const r = this.retry;
    this.stop();
    r?.run();
  }
}

export const RETRY_MIN_MS = 2000;
export const RETRY_MAX_MS = 60_000;

/** Push until a pass stores nothing (bounded): each pass reads the state the previous acknowledgement recorded. */
export async function syncUntilSettled(once: () => Promise<string[]>, maxPasses = 5): Promise<string[]> {
  const stored: string[] = [];
  for (let i = 0; i < maxPasses; i++) {
    const pass = await once();
    if (pass.length === 0) break;
    stored.push(...pass);
  }
  return stored;
}

/**
 * Before a new version is assigned: every earlier push is settled. Sent ones
 * are looked up by `opId` (applied ones are recorded through the outbox
 * event); ones the host never received go again or are found stale. False
 * while any outcome is still unknown, so nothing new is pushed on a guess.
 */
export async function settlePushes(client: OutboxClient, timeoutMs?: number): Promise<boolean> {
  try {
    await reconcilePushes(client, timeoutMs);
    for (const item of client.state.ops.filter((o) => o.op.kind === 'push')) await sendOp(client, item, timeoutMs);
    return true;
  } catch {
    // No answer, held, or no session: unknown.
    return false;
  }
}
