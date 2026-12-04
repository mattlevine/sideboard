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
  it('puts the Chief Orchestrator on top with parentless orchestrators as implicit reports', () => {
    const roots = buildOrgTree([
      t('chief', { chiefOrchestrator: true }),
      t('legacy'),
      t('reviews', { parentThreadId: 'chief' }),
      t('sub', { parentThreadId: 'reviews' }),
    ]);
    expect(roots).toHaveLength(1);
    const chief = roots[0]!;
    expect(chief.chiefOrchestrator).toBe(true);
    expect(chief.depth).toBe(0);
    expect(chief.orchestrators.map((m) => m.id)).toEqual(['legacy', 'reviews']);
    expect(chief.orchestrators[0]!.implicitParent).toBe(true);
    expect(chief.orchestrators[1]!.implicitParent).toBe(false);
    expect(findOrgNode(roots, 'sub')?.depth).toBe(2);
    expect(findOrgNode(roots, 'sub')?.parentId).toBe('reviews');
    expect(chief.rollup.orchestrators).toBe(3);
  });

  it('without a Chief Orchestrator returns parentless orchestrators at depth 1', () => {
    const roots = buildOrgTree([t('a'), t('b', { parentThreadId: 'a' })]);
    expect(roots.map((r) => [r.id, r.depth])).toEqual([['a', 1]]);
    expect(roots[0]!.orchestrators[0]!.depth).toBe(2);
  });

  it('collapses a quota chain to its live tip and never nests a continuation', () => {
    const roots = buildOrgTree([
      t('chief', { chiefOrchestrator: true }),
      t('m1', { parentThreadId: 'chief' }),
      ws('w1', 'm1'),
      // m1 hit a limit → m1b continues (parent = m1, like quota-failover)
      t('m1b', { parentThreadId: 'm1', quotaContinuedFromId: 'm1' }),
      ws('w2', 'm1b'),
      t('m1c', { parentThreadId: 'm1b', quotaContinuedFromId: 'm1b' }),
    ]);
    const chief = roots[0]!;
    expect(chief.orchestrators).toHaveLength(1);
    const m1 = chief.orchestrators[0]!;
    expect(m1.id).toBe('m1c');
    expect(m1.chainIds).toEqual(['m1', 'm1b', 'm1c']);
    expect(m1.orchestrators).toHaveLength(0);
    expect(m1.workspaces.map((w) => w.id).sort()).toEqual(['w1', 'w2']);
    expect(flattenOrgTree(roots)).toHaveLength(2);
    expect(findOrgNode(roots, 'm1')?.id).toBe('m1c');
  });

  it('keeps the parent of a chain whose original was archived', () => {
    const roots = buildOrgTree([
      t('chief', { chiefOrchestrator: true }),
      t('boss', { parentThreadId: 'chief' }),
      t('m', { parentThreadId: 'boss', status: 'archived' }),
      t('m2', { parentThreadId: 'm', quotaContinuedFromId: 'm' }),
    ]);
    const node = findOrgNode(roots, 'm2')!;
    expect(node.parentId).toBe('boss');
    expect(node.chainIds).toEqual(['m', 'm2']);
  });

  it('collapses a Chief Orchestrator chain', () => {
    const roots = buildOrgTree([
      t('chief', { chiefOrchestrator: true }),
      t('cos2', { chiefOrchestrator: true, parentThreadId: 'chief', quotaContinuedFromId: 'chief' }),
      t('m', { parentThreadId: 'chief' }),
    ]);
    expect(roots).toHaveLength(1);
    expect(roots[0]!.id).toBe('cos2');
    expect(roots[0]!.orchestrators.map((m) => m.id)).toEqual(['m']);
  });

  it('drops archived orchestrators and their dead links', () => {
    const roots = buildOrgTree([
      t('chief', { chiefOrchestrator: true }),
      t('gone', { parentThreadId: 'chief', status: 'archived' }),
      t('orphan', { parentThreadId: 'gone' }),
    ]);
    expect(roots[0]!.orchestrators.map((m) => [m.id, m.implicitParent])).toEqual([['orphan', true]]);
  });

  it('breaks a parent cycle instead of looping', () => {
    const roots = buildOrgTree([
      t('chief', { chiefOrchestrator: true }),
      t('a', { parentThreadId: 'b' }),
      t('b', { parentThreadId: 'a' }),
    ]);
    const ids = flattenOrgTree(roots).map((n) => n.id).sort();
    expect(ids).toEqual(['a', 'b', 'chief']);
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
      t('chief', { chiefOrchestrator: true }),
      t('a', { parentThreadId: 'chief' }),
      ws('wa', 'a', { status: 'running' }),
      t('b', { parentThreadId: 'a' }),
      ws('wb', 'b', {
        agentBlock: { reason: 'Which API?', source: 'reported', at: '2026-12-01T00:00:00.000Z' },
      }),
      t('c', { parentThreadId: 'chief' }),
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
  });
});

describe('caps', () => {
  it('refuses past the depth cap', () => {
    const threads = [t('chief', { chiefOrchestrator: true })];
    let parent = 'chief';
    for (let i = 1; i <= MAX_ORCHESTRATOR_DEPTH; i++) {
      threads.push(t(`d${i}`, { parentThreadId: parent }));
      parent = `d${i}`;
    }
    const roots = buildOrgTree(threads);
    expect(createOrchestratorBlockedReason(roots, `d${MAX_ORCHESTRATOR_DEPTH - 1}`)).toBeNull();
    expect(createOrchestratorBlockedReason(roots, `d${MAX_ORCHESTRATOR_DEPTH}`)).toMatch(/depth cap/);
  });

  it('refuses past the per-org orchestrator cap', () => {
    const threads = [t('chief', { chiefOrchestrator: true })];
    for (let i = 0; i < MAX_ORCHESTRATORS_PER_ROOT; i++) threads.push(t(`m${i}`, { parentThreadId: 'chief' }));
    const roots = buildOrgTree(threads);
    expect(orgOrchestratorCount(roots)).toBe(MAX_ORCHESTRATORS_PER_ROOT);
    expect(createOrchestratorBlockedReason(roots, 'chief')).toMatch(/Orchestrator cap/);
  });

  it('counts a quota chain once', () => {
    const roots = buildOrgTree([
      t('chief', { chiefOrchestrator: true }),
      t('m', { parentThreadId: 'chief' }),
      t('m2', { parentThreadId: 'm', quotaContinuedFromId: 'm' }),
    ]);
    expect(orgOrchestratorCount(roots)).toBe(1);
    // A continuation tip is depth 1 like its chain, not depth 2.
    expect(findOrgNode(roots, 'm2')?.depth).toBe(1);
  });

  it('refuses a parent that is not a live orchestrator', () => {
    const roots = buildOrgTree([t('chief', { chiefOrchestrator: true }), ws('w', 'chief')]);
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
    expect(orgDisplayName({ title: 'x', chiefOrchestrator: true })).toBe('Chief Orchestrator');
  });

  it('orgReportsToName skips the quota link', () => {
    const rows = new Map(
      [
        t('chief', { chiefOrchestrator: true, title: 'Chief Orchestrator' }),
        t('m', { parentThreadId: 'chief', title: 'Reviews' }),
        t('m2', { parentThreadId: 'm', quotaContinuedFromId: 'm', title: 'Reviews' }),
        t('sub', { parentThreadId: 'm2', title: 'Nits' }),
        t('lone'),
      ].map((r) => [r.id, r]),
    );
    const find = (id: string) => rows.get(id);
    expect(orgReportsToName(rows.get('m2')!, find)).toBe('Chief Orchestrator');
    expect(orgReportsToName(rows.get('sub')!, find)).toBe('Reviews orchestrator');
    expect(orgReportsToName(rows.get('lone')!, find)).toBeNull();
    expect(orgReportsToName(rows.get('chief')!, find)).toBeNull();
  });
});
