import { newOpenPrSyncIds, openPrWorktreesFromKey } from './follow-thread-pr';

/**
 * Follows GitHub PR state for live workspaces (`getPrMeta` persists it).
 *
 * Open PRs refresh every minute so an external merge turns purple and
 * auto-archives. Closed PRs refresh too, more slowly: a closed-unmerged PR
 * is labeled Closed in the sidebar and left off the Board, so a PR reopened
 * on GitHub must come back without anyone opening its workspace. Merged is
 * terminal and is not polled.
 *
 * A worktree is fetched once when it first appears in a kind (app launch
 * included), then on that kind's interval, on window focus / visible, and on
 * Board Refresh (`syncAll`).
 */
export type PrSyncKind = 'open' | 'closed';

export const PR_SYNC_INTERVAL_MS: Record<PrSyncKind, number> = {
  open: 60_000,
  closed: 5 * 60_000,
};

export type PrSyncThread = {
  id: string;
  worktreePath?: string | null;
  prUrl?: string | null;
  prState?: string | null;
};

function prSyncKind(thread: PrSyncThread): PrSyncKind | null {
  if (!thread.prUrl?.trim()) return null;
  const state = (thread.prState ?? '').trim().toUpperCase();
  if (state === 'MERGED') return null;
  return state === 'CLOSED' ? 'closed' : 'open';
}

/** `id:worktree|…` for one kind, sorted, so the key changes only when the set does. */
export function prSyncKey(threads: PrSyncThread[], kind: PrSyncKind): string {
  return threads
    .filter((t) => prSyncKind(t) === kind)
    .map((t) => `${t.id}:${(t.worktreePath || '').replace(/\/$/, '')}`)
    .sort()
    .join('|');
}

export class PrStateSync {
  private readonly keys: Record<PrSyncKind, string> = { open: '', closed: '' };
  private readonly seen: Record<PrSyncKind, Set<string>> = { open: new Set(), closed: new Set() };
  private readonly running = new Set<PrSyncKind>();
  private readonly pending = new Map<PrSyncKind, 'new' | 'all'>();

  constructor(
    private readonly deps: {
      getPrMeta: (id: string) => Promise<unknown>;
      /** Skip network while the window is hidden; focus / visible syncs again. */
      isHidden?: () => boolean;
    },
  ) {}

  /** Feed the live thread list. Worktrees new to a kind are fetched now. */
  setThreads(threads: PrSyncThread[]): Promise<void> {
    const work: Promise<string[]>[] = [];
    for (const kind of ['open', 'closed'] as const) {
      const key = prSyncKey(threads, kind);
      if (key === this.keys[kind]) continue;
      this.keys[kind] = key;
      // Empty: forget every worktree so one that reappears is treated as new.
      if (!key) this.seen[kind].clear();
      else work.push(this.sync(kind, 'new'));
    }
    return Promise.all(work).then(() => undefined);
  }

  /** Window focus, visible again, or Board Refresh: every open and closed PR. */
  syncAll(): Promise<void> {
    return Promise.all([this.sync('open', 'all'), this.sync('closed', 'all')]).then(() => undefined);
  }

  /** Fetch one kind. Returns the thread ids it asked GitHub about. */
  async sync(kind: PrSyncKind, mode: 'new' | 'all'): Promise<string[]> {
    if (this.deps.isHidden?.()) return [];
    if (this.running.has(kind)) {
      // Run again when this pass ends, so a worktree that appeared meanwhile is not dropped.
      if (this.pending.get(kind) !== 'all') this.pending.set(kind, mode);
      return [];
    }
    const key = this.keys[kind];
    const ids =
      mode === 'new'
        ? newOpenPrSyncIds(key, this.seen[kind])
        : openPrWorktreesFromKey(key).map((row) => {
            this.seen[kind].add(row.worktree);
            return row.id;
          });
    if (ids.length === 0) return [];
    this.running.add(kind);
    try {
      for (const id of ids) {
        try {
          await this.deps.getPrMeta(id);
        } catch {
          // ignore per-thread failures (offline / no PR)
        }
      }
    } finally {
      this.running.delete(kind);
    }
    const again = this.pending.get(kind);
    if (again) {
      this.pending.delete(kind);
      return [...ids, ...(await this.sync(kind, again))];
    }
    return ids;
  }
}
