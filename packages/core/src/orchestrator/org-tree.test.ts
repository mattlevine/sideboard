import { describe, expect, it } from 'vitest';
import {
  buildOrgTree,
  createManagerBlockedReason,
  findOrgNode,
  flattenOrgTree,
  managerDisplayName,
  managerReportsToName,
  MAX_MANAGER_DEPTH,
  MAX_MANAGERS_PER_ROOT,
  orgManagerCount,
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
  it('puts the Chief of Staff on top with parentless managers as implicit reports', () => {
    const roots = buildOrgTree([
      t('cos', { chiefOfStaff: true }),
      t('legacy'),
      t('reviews', { parentThreadId: 'cos' }),
      t('sub', { parentThreadId: 'reviews' }),
    ]);
    expect(roots).toHaveLength(1);
    const cos = roots[0]!;
    expect(cos.chiefOfStaff).toBe(true);
    expect(cos.depth).toBe(0);
    expect(cos.managers.map((m) => m.id)).toEqual(['legacy', 'reviews']);
    expect(cos.managers[0]!.implicitParent).toBe(true);
    expect(cos.managers[1]!.implicitParent).toBe(false);
    expect(findOrgNode(roots, 'sub')?.depth).toBe(2);
    expect(findOrgNode(roots, 'sub')?.parentId).toBe('reviews');
    expect(cos.rollup.managers).toBe(3);
  });

  it('without a Chief of Staff returns parentless managers at depth 1', () => {
    const roots = buildOrgTree([t('a'), t('b', { parentThreadId: 'a' })]);
    expect(roots.map((r) => [r.id, r.depth])).toEqual([['a', 1]]);
    expect(roots[0]!.managers[0]!.depth).toBe(2);
  });

  it('collapses a quota chain to its live tip and never nests a continuation', () => {
    const roots = buildOrgTree([
      t('cos', { chiefOfStaff: true }),
      t('m1', { parentThreadId: 'cos' }),
      ws('w1', 'm1'),
      // m1 hit a limit → m1b continues (parent = m1, like quota-failover)
      t('m1b', { parentThreadId: 'm1', quotaContinuedFromId: 'm1' }),
      ws('w2', 'm1b'),
      t('m1c', { parentThreadId: 'm1b', quotaContinuedFromId: 'm1b' }),
    ]);
    const cos = roots[0]!;
    expect(cos.managers).toHaveLength(1);
    const m1 = cos.managers[0]!;
    expect(m1.id).toBe('m1c');
    expect(m1.chainIds).toEqual(['m1', 'm1b', 'm1c']);
    expect(m1.managers).toHaveLength(0);
    expect(m1.workspaces.map((w) => w.id).sort()).toEqual(['w1', 'w2']);
    expect(flattenOrgTree(roots)).toHaveLength(2);
    expect(findOrgNode(roots, 'm1')?.id).toBe('m1c');
  });

  it('keeps the parent of a chain whose original was archived', () => {
    const roots = buildOrgTree([
      t('cos', { chiefOfStaff: true }),
      t('boss', { parentThreadId: 'cos' }),
      t('m', { parentThreadId: 'boss', status: 'archived' }),
      t('m2', { parentThreadId: 'm', quotaContinuedFromId: 'm' }),
    ]);
    const node = findOrgNode(roots, 'm2')!;
    expect(node.parentId).toBe('boss');
    expect(node.chainIds).toEqual(['m', 'm2']);
  });

  it('collapses a Chief of Staff chain', () => {
    const roots = buildOrgTree([
      t('cos', { chiefOfStaff: true }),
      t('cos2', { chiefOfStaff: true, parentThreadId: 'cos', quotaContinuedFromId: 'cos' }),
      t('m', { parentThreadId: 'cos' }),
    ]);
    expect(roots).toHaveLength(1);
    expect(roots[0]!.id).toBe('cos2');
    expect(roots[0]!.managers.map((m) => m.id)).toEqual(['m']);
  });

  it('drops archived managers and their dead links', () => {
    const roots = buildOrgTree([
      t('cos', { chiefOfStaff: true }),
      t('gone', { parentThreadId: 'cos', status: 'archived' }),
      t('orphan', { parentThreadId: 'gone' }),
    ]);
    expect(roots[0]!.managers.map((m) => [m.id, m.implicitParent])).toEqual([['orphan', true]]);
  });

  it('breaks a parent cycle instead of looping', () => {
    const roots = buildOrgTree([
      t('cos', { chiefOfStaff: true }),
      t('a', { parentThreadId: 'b' }),
      t('b', { parentThreadId: 'a' }),
    ]);
    const ids = flattenOrgTree(roots).map((n) => n.id).sort();
    expect(ids).toEqual(['a', 'b', 'cos']);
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
      t('cos', { chiefOfStaff: true }),
      t('a', { parentThreadId: 'cos' }),
      ws('wa', 'a', { status: 'running' }),
      t('b', { parentThreadId: 'a' }),
      ws('wb', 'b', {
        agentBlock: { reason: 'Which API?', source: 'reported', at: '2026-12-01T00:00:00.000Z' },
      }),
      t('c', { parentThreadId: 'cos' }),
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
    const threads = [t('cos', { chiefOfStaff: true })];
    let parent = 'cos';
    for (let i = 1; i <= MAX_MANAGER_DEPTH; i++) {
      threads.push(t(`d${i}`, { parentThreadId: parent }));
      parent = `d${i}`;
    }
    const roots = buildOrgTree(threads);
    expect(createManagerBlockedReason(roots, `d${MAX_MANAGER_DEPTH - 1}`)).toBeNull();
    expect(createManagerBlockedReason(roots, `d${MAX_MANAGER_DEPTH}`)).toMatch(/depth cap/);
  });

  it('refuses past the per-org manager cap', () => {
    const threads = [t('cos', { chiefOfStaff: true })];
    for (let i = 0; i < MAX_MANAGERS_PER_ROOT; i++) threads.push(t(`m${i}`, { parentThreadId: 'cos' }));
    const roots = buildOrgTree(threads);
    expect(orgManagerCount(roots)).toBe(MAX_MANAGERS_PER_ROOT);
    expect(createManagerBlockedReason(roots, 'cos')).toMatch(/Manager cap/);
  });

  it('counts a quota chain once', () => {
    const roots = buildOrgTree([
      t('cos', { chiefOfStaff: true }),
      t('m', { parentThreadId: 'cos' }),
      t('m2', { parentThreadId: 'm', quotaContinuedFromId: 'm' }),
    ]);
    expect(orgManagerCount(roots)).toBe(1);
    // A continuation tip is depth 1 like its chain, not depth 2.
    expect(findOrgNode(roots, 'm2')?.depth).toBe(1);
  });

  it('refuses a parent that is not a live manager', () => {
    const roots = buildOrgTree([t('cos', { chiefOfStaff: true }), ws('w', 'cos')]);
    expect(createManagerBlockedReason(roots, 'w')).toMatch(/not a live manager/);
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

  it('names managers with their title', () => {
    expect(managerDisplayName({ title: 'Reviews' })).toBe('Reviews manager');
    expect(managerDisplayName({ title: 'Release manager' })).toBe('Release manager');
    expect(managerDisplayName({ title: 'x', chiefOfStaff: true })).toBe('Chief of Staff');
  });

  it('managerReportsToName skips the quota link', () => {
    const rows = new Map(
      [
        t('cos', { chiefOfStaff: true, title: 'Chief of Staff' }),
        t('m', { parentThreadId: 'cos', title: 'Reviews' }),
        t('m2', { parentThreadId: 'm', quotaContinuedFromId: 'm', title: 'Reviews' }),
        t('sub', { parentThreadId: 'm2', title: 'Nits' }),
        t('lone'),
      ].map((r) => [r.id, r]),
    );
    const find = (id: string) => rows.get(id);
    expect(managerReportsToName(rows.get('m2')!, find)).toBe('Chief of Staff');
    expect(managerReportsToName(rows.get('sub')!, find)).toBe('Reviews manager');
    expect(managerReportsToName(rows.get('lone')!, find)).toBeNull();
    expect(managerReportsToName(rows.get('cos')!, find)).toBeNull();
  });
});
