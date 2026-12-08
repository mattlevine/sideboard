import { describe, expect, it } from 'vitest';
import {
  buildOrgTree,
  createOrchestratorBlockedReason,
  findOrgNode,
  flattenOrgTree,
  orgDisplayName,
  orgReportsToName,
  MAX_ORCHESTRATOR_DEPTH,
  MAX_ORCHESTRATORS_PER_ROOT,
  orgOrchestratorCount,
  wouldCreateParentCycle,
  type OrgThread,
} from './org-tree.js';

let clock = 0;
function t(id: string, over: Partial<OrgThread> = {}): OrgThread {
  clock += 1;
  return {
    id,
    title: id,
    status: 'idle',
    sourceType: 'orchestration',
    sourceRef: `goal ${id}`,
    repoPath: '__global__',
    worktreePath: '/data/global',
    parentThreadId: null,
    createdAt: `2026-12-01T00:00:${String(clock).padStart(2, '0')}.000Z`,
    agent: 'claude',
    agentBlock: null,
    lastError: null,
    // A parented orchestration fixture is a create_orchestrator sub-orchestrator (forks opt out with subOrchestrator: false).
    ...(over.parentThreadId && (over.sourceType ?? 'orchestration') === 'orchestration' ? { subOrchestrator: true } : {}),
    ...over,
  };
}
function ws(id: string, parent: string, over: Partial<OrgThread> = {}): OrgThread {
  return t(id, {
    sourceType: 'branch',
    repoPath: '/repo',
    worktreePath: `/wt/${id}`,
    parentThreadId: parent,
    ...over,
  });
}

describe('buildOrgTree', () => {
  it('returns parentless orchestrators as top-level nodes with sub-orchestrators under them', () => {
    const roots = buildOrgTree([
      t('top'),
      t('legacy'),
      t('reviews', { parentThreadId: 'top' }),
      t('sub', { parentThreadId: 'reviews' }),
    ]);
    expect(roots.map((r) => [r.id, r.depth, r.parentId])).toEqual([
      ['top', 0, null],
      ['legacy', 0, null],
    ]);
    const top = roots[0]!;
    expect(top.orchestrators.map((m) => m.id)).toEqual(['reviews']);
    expect(findOrgNode(roots, 'sub')?.depth).toBe(2);
    expect(findOrgNode(roots, 'sub')?.parentId).toBe('reviews');
    expect(top.rollup.orchestrators).toBe(2);
  });

  it('collapses a quota chain to its live tip and never nests a continuation', () => {
    const roots = buildOrgTree([
      t('top'),
      t('m1', { parentThreadId: 'top' }),
      ws('w1', 'm1'),
      // m1 hit a limit → m1b continues (parent = m1, like quota-failover)
      t('m1b', { parentThreadId: 'm1', quotaContinuedFromId: 'm1' }),
      ws('w2', 'm1b'),
      t('m1c', { parentThreadId: 'm1b', quotaContinuedFromId: 'm1b' }),
    ]);
    const top = roots[0]!;
    expect(top.orchestrators).toHaveLength(1);
    const m1 = top.orchestrators[0]!;
    expect(m1.id).toBe('m1c');
    expect(m1.chainIds).toEqual(['m1', 'm1b', 'm1c']);
    expect(m1.orchestrators).toHaveLength(0);
    expect(m1.workspaces.map((w) => w.id).sort()).toEqual(['w1', 'w2']);
    expect(flattenOrgTree(roots)).toHaveLength(2);
    expect(findOrgNode(roots, 'm1')?.id).toBe('m1c');
  });

  it('collapses a chain from forward links alone, through an archived middle member', () => {
    const roots = buildOrgTree([
      t('top'),
      t('m', { parentThreadId: 'top', status: 'archived', quotaContinuationIds: ['m2'] }),
      t('m2', { parentThreadId: 'm', status: 'archived', quotaContinuationIds: ['m3'] }),
      t('m3', { parentThreadId: 'm2' }),
      ws('w', 'm'),
    ]);
    const top = roots[0]!;
    expect(top.orchestrators.map((n) => n.id)).toEqual(['m3']);
    expect(top.orchestrators[0]!.chainIds).toEqual(['m', 'm2', 'm3']);
    expect(top.orchestrators[0]!.orchestrators).toEqual([]);
    expect(top.orchestrators[0]!.workspaces.map((w) => w.id)).toEqual(['w']);
  });

  it('orgReportsToName skips a forward-linked quota link', () => {
    const rows = new Map(
      [
        t('top', { title: 'Release' }),
        t('m', { parentThreadId: 'top', title: 'Reviews', quotaContinuationIds: ['m2'] }),
        t('m2', { parentThreadId: 'm', title: 'Reviews' }),
      ].map((r) => [r.id, r]),
    );
    expect(orgReportsToName(rows.get('m2')!, (id) => rows.get(id))).toBe('Release orchestrator');
  });

  it('keeps the parent of a chain whose original was archived', () => {
    const roots = buildOrgTree([
      t('top'),
      t('boss', { parentThreadId: 'top' }),
      t('m', { parentThreadId: 'boss', status: 'archived' }),
      t('m2', { parentThreadId: 'm', quotaContinuedFromId: 'm' }),
    ]);
    const node = findOrgNode(roots, 'm2')!;
    expect(node.parentId).toBe('boss');
    expect(node.chainIds).toEqual(['m', 'm2']);
  });

  it('collapses a top-level chain and keeps its sub-orchestrators', () => {
    const roots = buildOrgTree([
      t('top'),
      t('top2', { parentThreadId: 'top', quotaContinuedFromId: 'top' }),
      t('m', { parentThreadId: 'top' }),
    ]);
    expect(roots).toHaveLength(1);
    expect(roots[0]!.id).toBe('top2');
    expect(roots[0]!.orchestrators.map((m) => m.id)).toEqual(['m']);
  });

  it('drops archived orchestrators and their dead links', () => {
    const roots = buildOrgTree([
      t('top'),
      t('gone', { parentThreadId: 'top', status: 'archived' }),
      t('orphan', { parentThreadId: 'gone' }),
    ]);
    expect(roots.map((m) => [m.id, m.depth])).toEqual([['top', 0], ['orphan', 0]]);
    expect(roots[0]!.orchestrators).toEqual([]);
  });

  it('keeps an orchestration fork (parent link, no subOrchestrator marker) at the top level', () => {
    const roots = buildOrgTree([
      t('top'),
      t('fork', { parentThreadId: 'top', subOrchestrator: false }),
      t('sub', { parentThreadId: 'top' }),
      t('fork-of-sub', { parentThreadId: 'sub', subOrchestrator: false }),
    ]);
    expect(roots.map((m) => [m.id, m.depth])).toEqual([['top', 0], ['fork', 0], ['fork-of-sub', 0]]);
    expect(roots[0]!.orchestrators.map((m) => m.id)).toEqual(['sub']);
    expect(createOrchestratorBlockedReason(roots, 'fork')).toBeNull();
  });

  it('breaks a parent cycle instead of looping', () => {
    const roots = buildOrgTree([
      t('top'),
      t('a', { parentThreadId: 'b' }),
      t('b', { parentThreadId: 'a' }),
    ]);
    const ids = flattenOrgTree(roots).map((n) => n.id).sort();
    expect(ids).toEqual(['a', 'b', 'top']);
    expect(roots.every((n) => n.depth === 0)).toBe(true);
  });

  it('groups workspace chats by checkout and walks fork parents', () => {
    const roots = buildOrgTree([
      t('m'),
      ws('w1', 'm', { worktreePath: '/wt/one' }),
      ws('w1-fork', 'w1', { worktreePath: '/wt/one' }),
      ws('w2', 'm', { status: 'running' }),
      ws('stray', 'nobody'),
    ]);
    const m = roots[0]!;
    expect(m.workspaces).toHaveLength(2);
    const one = m.workspaces.find((w) => w.worktreePath === '/wt/one')!;
    expect(one.chatIds).toEqual(['w1', 'w1-fork']);
    expect(m.rollup).toMatchObject({ workspaces: 2, running: 1, idle: 1, urgency: 'running' });
  });

  it('rolls up the most urgent status: blocked > running > idle', () => {
    const roots = buildOrgTree([
      t('top'),
      t('a', { parentThreadId: 'top' }),
      ws('wa', 'a', { status: 'running' }),
      t('b', { parentThreadId: 'a' }),
      ws('wb', 'b', {
        agentBlock: { reason: 'Which API?', source: 'reported', at: '2026-12-01T00:00:00.000Z' },
      }),
      t('c', { parentThreadId: 'top' }),
      ws('wc', 'c', { status: 'error', lastError: 'boom' }),
    ]);
    const a = findOrgNode(roots, 'a')!;
    expect(a.rollup.urgency).toBe('blocked');
    expect(a.rollup.workspaces).toBe(2);
    const b = findOrgNode(roots, 'b')!;
    expect(b.workspaces[0]!.blockedReason).toBe('Which API?');
    const c = findOrgNode(roots, 'c')!;
    expect(c.workspaces[0]).toMatchObject({ urgency: 'blocked', blockedReason: 'boom' });
    expect(roots[0]!.rollup.urgency).toBe('blocked');
    expect(roots[0]!.rollup.orchestrators).toBe(3);
  });
});

describe('caps', () => {
  it('refuses past the depth cap', () => {
    const threads = [t('top')];
    let parent = 'top';
    for (let i = 1; i <= MAX_ORCHESTRATOR_DEPTH; i++) {
      threads.push(t(`d${i}`, { parentThreadId: parent }));
      parent = `d${i}`;
    }
    const roots = buildOrgTree(threads);
    expect(createOrchestratorBlockedReason(roots, `d${MAX_ORCHESTRATOR_DEPTH - 1}`)).toBeNull();
    expect(createOrchestratorBlockedReason(roots, `d${MAX_ORCHESTRATOR_DEPTH}`)).toMatch(/depth cap/);
  });

  it('refuses past the per-org orchestrator cap', () => {
    const threads = [t('top')];
    for (let i = 1; i < MAX_ORCHESTRATORS_PER_ROOT; i++) threads.push(t(`m${i}`, { parentThreadId: 'top' }));
    const roots = buildOrgTree(threads);
    expect(orgOrchestratorCount(roots)).toBe(MAX_ORCHESTRATORS_PER_ROOT);
    expect(createOrchestratorBlockedReason(roots, 'top')).toMatch(/Orchestrator cap/);
  });

  it('counts a quota chain once', () => {
    const roots = buildOrgTree([
      t('top'),
      t('m', { parentThreadId: 'top' }),
      t('m2', { parentThreadId: 'm', quotaContinuedFromId: 'm' }),
    ]);
    expect(orgOrchestratorCount(roots)).toBe(2);
    // A continuation tip is depth 1 like its chain, not depth 2.
    expect(findOrgNode(roots, 'm2')?.depth).toBe(1);
  });

  it('refuses a parent that is not a live orchestrator', () => {
    const roots = buildOrgTree([t('top'), ws('w', 'top')]);
    expect(createOrchestratorBlockedReason(roots, 'w')).toMatch(/not a live orchestrator/);
  });
});

describe('helpers', () => {
  it('wouldCreateParentCycle walks the parent chain', () => {
    const rows = new Map(
      [t('a'), t('b', { parentThreadId: 'a' }), t('c', { parentThreadId: 'b' })].map((r) => [r.id, r]),
    );
    const find = (id: string) => rows.get(id);
    expect(wouldCreateParentCycle('a', 'c', find)).toBe(true);
    expect(wouldCreateParentCycle('a', 'a', find)).toBe(true);
    expect(wouldCreateParentCycle('c', 'a', find)).toBe(false);
    expect(wouldCreateParentCycle('x', null, find)).toBe(false);
  });

  it('names orchestrators with their title', () => {
    expect(orgDisplayName({ title: 'Reviews' })).toBe('Reviews orchestrator');
    expect(orgDisplayName({ title: 'Release orchestrator' })).toBe('Release orchestrator');
  });

  it('orgReportsToName skips the quota link', () => {
    const rows = new Map(
      [
        t('top', { title: 'Release' }),
        t('m', { parentThreadId: 'top', title: 'Reviews' }),
        t('m2', { parentThreadId: 'm', quotaContinuedFromId: 'm', title: 'Reviews' }),
        t('sub', { parentThreadId: 'm2', title: 'Nits' }),
        t('lone'),
        t('fork', { parentThreadId: 'top', subOrchestrator: false }),
      ].map((r) => [r.id, r]),
    );
    const find = (id: string) => rows.get(id);
    expect(orgReportsToName(rows.get('m2')!, find)).toBe('Release orchestrator');
    expect(orgReportsToName(rows.get('sub')!, find)).toBe('Reviews orchestrator');
    expect(orgReportsToName(rows.get('lone')!, find)).toBeNull();
    expect(orgReportsToName(rows.get('top')!, find)).toBeNull();
    expect(orgReportsToName(rows.get('fork')!, find)).toBeNull();
  });
});
