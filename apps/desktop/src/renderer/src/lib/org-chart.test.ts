import { describe, expect, it } from 'vitest';
import type { Thread } from '@sideboard-ai/core';
import {
  buildOrgTree,
  confirmRootOrchestratorArchive,
  findOrgNode,
  orgChainTipOf,
  orgRollupBadge,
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

  it('maps earlier quota-chain members to the tip so the sidebar shows one row', () => {
    const roots = buildOrgTree([
      row('top', { rootOrchestrator: true }),
      // As quota failover writes it: forward link on the original, parent = earlier self.
      row('rel', { title: 'Release', parentThreadId: 'top', agent: 'claude', quotaContinuationIds: ['rel2'] }),
      row('rel2', { title: 'Release', parentThreadId: 'rel', quotaContinuedFromId: 'rel', agent: 'codex' }),
      row('solo', { parentThreadId: 'top' }),
    ]);
    const tipOf = orgChainTipOf(roots);
    expect([...tipOf]).toEqual([['rel', 'rel2']]);
  });

  it('confirms before archiving the Chief of Staff only', () => {
    const threads = [row('top', { rootOrchestrator: true }), row('m')];
    const asked: string[] = [];
    const no = (m: string) => (asked.push(m), false);
    expect(confirmRootOrchestratorArchive(['m'], threads, no)).toBe(true);
    expect(asked).toHaveLength(0);
    expect(confirmRootOrchestratorArchive(['top'], threads, no)).toBe(false);
    expect(asked[0]).toMatch(/Chief of Staff/);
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
