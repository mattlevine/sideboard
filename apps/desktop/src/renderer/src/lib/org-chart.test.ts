import { describe, expect, it } from 'vitest';
import type { Thread } from '@sideboard-ai/core';
import {
  buildOrgTree,
  findOrgNode,
  orgChainTipOf,
  orgRollupBadge,
  nestOrgRoster,
  nestOrgSidebarChats,
  orgRosterChildren,
} from './org-chart';

let n = 0;
function row(id: string, over: Partial<Thread> = {}): Thread {
  n += 1;
  return {
    id,
    title: id,
    status: 'idle',
    sourceType: 'orchestration',
    sourceRef: id,
    repoPath: '__global__',
    worktreePath: '/g',
    parentThreadId: null,
    createdAt: `2026-12-01T00:00:${String(n).padStart(2, '0')}.000Z`,
    agent: 'claude',
    messages: [],
    queue: [],
    // A parented orchestration fixture is a create_orchestrator sub-orchestrator (forks opt out with subOrchestrator: false).
    ...(over.parentThreadId && (over.sourceType ?? 'orchestration') === 'orchestration' ? { subOrchestrator: true } : {}),
    ...over,
  } as Thread;
}
const wt = (id: string, parent: string, over: Partial<Thread> = {}) =>
  row(id, { sourceType: 'branch', repoPath: '/r', worktreePath: `/wt/${id}`, parentThreadId: parent, ...over });

describe('org-chart', () => {
  it('roster includes workspaces from the whole quota chain, not sub-orchestrators', () => {
    const threads = [
      row('m'),
      wt('w1', 'm'),
      row('m2', { parentThreadId: 'm', quotaContinuedFromId: 'm' }),
      wt('w2', 'm2'),
      row('sub', { parentThreadId: 'm2' }),
    ];
    const tip = threads.find((t) => t.id === 'm2')!;
    expect(orgRosterChildren(threads, tip).map((t) => t.id).sort()).toEqual(['w1', 'w2']);
  });

  it('roster lists forks and stack layers it owns, nested under the workspace they came from', () => {
    const threads = [
      row('sync', { title: 'Phone sync' }),
      wt('ws', 'sync'),
      // fork_workspace and stack layers parent to the worktree chat, not the orchestrator.
      wt('fork', 'ws', { title: 'sync: conflict banner (fork, CRDT merge)' }),
      wt('layer1', 'ws'),
      wt('layer2', 'layer1'),
      wt('other', 'sync'),
      row('sub', { parentThreadId: 'sync' }),
      wt('sub-ws', 'sub'),
      wt('gone', 'ws', { status: 'archived' }),
    ];
    const roster = orgRosterChildren(threads, threads[0]!);
    expect(roster.map((t) => t.id).sort()).toEqual(['fork', 'layer1', 'layer2', 'other', 'ws']);
    const rows = nestOrgRoster(roster).map((r) => `${'-'.repeat(r.depth)}${r.thread.id}`);
    expect(rows).toEqual(['ws', '-fork', '-layer1', '--layer2', 'other']);
    // Order among siblings follows the caller's (plan) order.
    const byPlan = ['other', 'layer1', 'fork', 'ws', 'layer2'].map((id) => roster.find((t) => t.id === id)!);
    expect(nestOrgRoster(byPlan).map((r) => r.thread.id)).toEqual(['other', 'ws', 'layer1', 'layer2', 'fork']);
  });

  it('maps earlier quota-chain members to the tip so the sidebar shows one row', () => {
    const roots = buildOrgTree([
      row('top'),
      // As quota failover writes it: forward link on the original, parent = earlier self.
      row('rel', { title: 'Release', parentThreadId: 'top', agent: 'claude', quotaContinuationIds: ['rel2'] }),
      row('rel2', { title: 'Release', parentThreadId: 'rel', quotaContinuedFromId: 'rel', agent: 'codex' }),
      row('solo', { parentThreadId: 'top' }),
    ]);
    const tipOf = orgChainTipOf(roots);
    expect([...tipOf]).toEqual([['rel', 'rel2']]);
  });

  it('sidebar nests sub-orchestrators under their parent; forks stay flat', () => {
    const rows = [
      row('a'),
      row('b'),
      row('fork', { parentThreadId: 'a', subOrchestrator: false }),
      row('a-sub', { parentThreadId: 'a' }),
      row('a-sub-sub', { parentThreadId: 'a-sub' }),
    ];
    const roots = buildOrgTree(rows);
    const nested = nestOrgSidebarChats(rows, roots).map((r) => [r.thread.id, r.depth]);
    expect(nested).toEqual([
      ['a', 0],
      ['a-sub', 1],
      ['a-sub-sub', 2],
      ['b', 0],
      ['fork', 0],
    ]);
  });

  it('rollup badge counts and picks the most urgent', () => {
    const roots = buildOrgTree([
      row('m'),
      wt('a', 'm', { status: 'running' }),
      wt('b', 'm', { status: 'error' }),
      row('empty'),
    ]);
    expect(orgRollupBadge(findOrgNode(roots, 'm'))).toMatchObject({ text: '2', urgency: 'blocked' });
    expect(orgRollupBadge(findOrgNode(roots, 'empty'))).toBeNull();
  });
});
