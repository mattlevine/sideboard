import type { SpritesApi } from './sprites-api.js';

/**
 * Lock's order for one Sprite (docs/system/self-hosted-cloud.md §21.3, finding
 * 5), shared by the host's pool and the Mac's half of Lock. A running tainted
 * Sprite's checkpoints are deleted first, one at a time (parallel deletes get
 * 409), within `budgetMs`. Every request is bounded by what is left of the
 * budget (review blocker 7), so one slow answer cannot hold the cold stop for
 * the client's 120 s. A stopped Sprite is never touched: deleting its
 * checkpoint would start it (measured). The budget runs on the wall clock.
 */
export async function deleteCheckpointsWhileRunning(api: SpritesApi, name: string, budgetMs: number): Promise<void> {
  const deadline = Date.now() + budgetMs;
  const left = () => deadline - Date.now();
  const bounded = async <T>(f: (capMs: number) => Promise<T>, fallback: T): Promise<T> => {
    const capMs = left();
    if (capMs <= 0) return fallback;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<T>((r) => (timer = setTimeout(() => r(fallback), capMs)));
    try {
      return await Promise.race([f(capMs).catch(() => fallback), expired]);
    } finally {
      clearTimeout(timer);
    }
  };
  const s = await bounded((capMs) => api.getSprite(name, { capMs }), null);
  if (s?.status !== 'running') return;
  const checkpoints = await bounded((capMs) => api.listCheckpoints(name, { capMs }), []);
  for (const cp of checkpoints) {
    if (left() <= 0) break;
    await bounded((capMs) => api.deleteCheckpoint(name, cp.id, { capMs }), undefined);
  }
}
