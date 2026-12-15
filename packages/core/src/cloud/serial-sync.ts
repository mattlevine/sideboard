/**
 * The owner Mac's pushes, one at a time (S3, follow-up review of #600). Two
 * syncs in flight both drew the next version from the same recorded state,
 * so the host refused the second, and a re-scope (A → All → B) left the cloud
 * on All while the Mac showed B. Here each push waits for the one before it,
 * and a sync runs again after each acknowledgement until nothing changed
 * since: the latest configuration is what the host ends with.
 */
export class SerialSync {
  private chain: Promise<unknown> = Promise.resolve();

  /** Run `task` after every task queued before it (whether that one failed or not). */
  run<T>(task: () => Promise<T>): Promise<T> {
    const next = this.chain.then(task, task);
    this.chain = next.catch(() => undefined);
    return next;
  }
}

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
