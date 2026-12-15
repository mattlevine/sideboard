import { describe, expect, it } from 'vitest';
import { classifyWorktreeColumn, classifyWorktreeListBadges } from '@sideboard/home-board';
import { PR_SYNC_INTERVAL_MS, PrStateSync, prSyncKey, type PrSyncThread } from './pr-state-sync';

type Row = PrSyncThread & { prIsDraft?: boolean };

/**
 * A fake host: `getPrMeta` reads GitHub (`remote`) and persists the state onto
 * the cached thread, like `orch.getPrMeta` does. The renderer only sees the
 * cache, and only through the sync path.
 */
function host(cache: Row[], remote: Record<string, { state: string; isDraft?: boolean }>) {
  const calls: string[] = [];
  const getPrMeta = async (id: string) => {
    calls.push(id);
    const row = cache.find((t) => t.id === id);
    const live = row?.prUrl ? remote[row.prUrl] : undefined;
    if (!row || !live) return null;
    row.prState = live.state;
    row.prIsDraft = Boolean(live.isDraft);
    return live;
  };
  return { calls, getPrMeta };
}

const PR = 'https://github.com/acme/app/pull/7';

describe('PrStateSync', () => {
  it('brings a PR reopened on GitHub back from Closed onto the Board through the sync', async () => {
    const cache: Row[] = [{ id: 'w1', worktreePath: '/wt/w1', prUrl: PR, prState: 'CLOSED' }];
    const remote = { [PR]: { state: 'CLOSED' } };
    const { calls, getPrMeta } = host(cache, remote);
    const sync = new PrStateSync({ getPrMeta });

    // Launch: the closed workspace is fetched once, still closed on GitHub.
    await sync.setThreads(cache);
    expect(calls).toEqual(['w1']);
    expect(classifyWorktreeColumn(cache)).toBeNull();
    expect(classifyWorktreeListBadges(cache, 'matt', '', { closed: true })[0]?.id).toBe('closed');

    // Someone reopens it as a draft on GitHub. The closed-PR pass picks it up
    // without anyone opening the workspace.
    remote[PR] = { state: 'OPEN', isDraft: true };
    await sync.sync('closed', 'all');
    expect(calls).toEqual(['w1', 'w1']);
    expect(cache[0]!.prState).toBe('OPEN');
    expect(classifyWorktreeColumn(cache)).toBe('draft');
    expect(classifyWorktreeListBadges(cache, 'matt', '', { closed: true })[0]?.id).toBe('draft');

    // It now follows the one-minute open-PR pass, not the closed one.
    await sync.setThreads(cache);
    expect(prSyncKey(cache, 'open')).toBe('w1:/wt/w1');
    expect(prSyncKey(cache, 'closed')).toBe('');
    expect(await sync.sync('closed', 'all')).toEqual([]);
    expect(await sync.sync('open', 'all')).toEqual(['w1']);
  });

  it('Board Refresh and window focus (syncAll) reach closed PRs too', async () => {
    const cache: Row[] = [
      { id: 'shut', worktreePath: '/wt/shut', prUrl: PR, prState: 'CLOSED' },
      { id: 'open', worktreePath: '/wt/open', prUrl: `${PR}0`, prState: 'OPEN' },
    ];
    const remote = { [PR]: { state: 'CLOSED' }, [`${PR}0`]: { state: 'OPEN' } };
    const { calls, getPrMeta } = host(cache, remote);
    const sync = new PrStateSync({ getPrMeta });
    await sync.setThreads(cache);
    calls.length = 0;

    remote[PR] = { state: 'OPEN' };
    await sync.syncAll();
    expect(calls.sort()).toEqual(['open', 'shut']);
    expect(classifyWorktreeColumn([cache[0]!])).toBe('review');
  });

  it('never polls a merged PR, polls closed more slowly than open, and skips while hidden', async () => {
    const cache: Row[] = [{ id: 'm', worktreePath: '/wt/m', prUrl: PR, prState: 'MERGED' }];
    let hidden = false;
    const { calls, getPrMeta } = host(cache, { [PR]: { state: 'MERGED' } });
    const sync = new PrStateSync({ getPrMeta, isHidden: () => hidden });
    await sync.setThreads(cache);
    await sync.syncAll();
    expect(calls).toEqual([]);
    expect(PR_SYNC_INTERVAL_MS.closed).toBeGreaterThan(PR_SYNC_INTERVAL_MS.open);

    cache[0]!.prState = 'CLOSED';
    hidden = true;
    await sync.setThreads(cache);
    expect(calls).toEqual([]);
    hidden = false;
    await sync.syncAll();
    expect(calls).toEqual(['m']);
  });

  it('does not drop a worktree that appears while a pass is running', async () => {
    const cache: Row[] = [{ id: 'a', worktreePath: '/wt/a', prUrl: PR, prState: 'CLOSED' }];
    let release: () => void = () => {};
    const calls: string[] = [];
    const sync = new PrStateSync({
      getPrMeta: (id) => {
        calls.push(id);
        return id === 'a' ? new Promise<void>((r) => (release = r)) : Promise.resolve();
      },
    });
    const first = sync.setThreads(cache);
    cache.push({ id: 'b', worktreePath: '/wt/b', prUrl: `${PR}1`, prState: 'CLOSED' });
    const second = sync.setThreads(cache);
    release();
    await Promise.all([first, second]);
    expect(calls).toEqual(['a', 'b']);
  });
});
