import { describe, expect, it } from 'vitest';
import { agentBlockFields, chatBlockedSuffix } from './agent-block.js';
import {
  buildFleet,
  buildUnownedWorkspaces,
  findFleetOrchestrator,
  fleetOwnerOf,
  orchestratorDisplayName,
  type FleetThread,
} from './fleet.js';

let clock = 0;
function t(id: string, over: Partial<FleetThread> = {}): FleetThread {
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
function ws(id: string, parent: string, over: Partial<FleetThread> = {}): FleetThread {
  return t(id, {
    sourceType: 'branch',
    repoPath: '/repo',
    worktreePath: `/wt/${id}`,
    parentThreadId: parent,
    ...over,
  });
}

describe('buildFleet', () => {
  it('lists every orchestrator side by side — no root, no nesting', () => {
    const fleet = buildFleet([t('a'), t('b'), t('c', { parentThreadId: 'a' })]);
    expect(fleet.map((n) => n.id)).toEqual(['a', 'b', 'c']);
    // An older orchestrator → orchestrator parent link does not nest it.
    expect(fleet.every((n) => !('orchestrators' in n))).toBe(true);
  });

  it('sorts oldest first', () => {
    const fleet = buildFleet([t('c'), t('a'), t('b')]);
    expect(fleet.map((n) => n.id)).toEqual(['c', 'a', 'b']);
  });

  it('collapses a quota chain to its live tip', () => {
    const fleet = buildFleet([
      t('m1'),
      ws('w1', 'm1'),
      // m1 hit a limit → m1b continues (parent = m1, like quota-failover)
      t('m1b', { parentThreadId: 'm1', quotaContinuedFromId: 'm1' }),
      ws('w2', 'm1b'),
      t('m1c', { parentThreadId: 'm1b', quotaContinuedFromId: 'm1b' }),
      t('other'),
    ]);
    expect(fleet).toHaveLength(2);
    const m1 = fleet[0]!;
    expect(m1).toMatchObject({ id: 'm1c', chainIds: ['m1', 'm1b', 'm1c'] });
    expect(m1.workspaces.map((w) => w.id).sort()).toEqual(['w1', 'w2']);
    expect(findFleetOrchestrator(fleet, 'm1')?.id).toBe('m1c');
  });

  it('collapses a chain from forward links alone, through an archived middle member', () => {
    const fleet = buildFleet([
      t('m', { status: 'archived', quotaContinuationIds: ['m2'] }),
      t('m2', { parentThreadId: 'm', status: 'archived', quotaContinuationIds: ['m3'] }),
      t('m3', { parentThreadId: 'm2' }),
      ws('w', 'm'),
    ]);
    expect(fleet.map((n) => n.id)).toEqual(['m3']);
    expect(fleet[0]!.chainIds).toEqual(['m', 'm2', 'm3']);
    expect(fleet[0]!.workspaces.map((w) => w.id)).toEqual(['w']);
  });

  it('drops archived orchestrators', () => {
    expect(buildFleet([t('gone', { status: 'archived' }), t('live')]).map((n) => n.id)).toEqual(['live']);
  });

  it('survives a parent-link cycle among orchestrators', () => {
    const fleet = buildFleet([t('a', { parentThreadId: 'b' }), t('b', { parentThreadId: 'a' })]);
    expect(fleet.map((n) => n.id).sort()).toEqual(['a', 'b']);
  });

  it('groups workspace chats by checkout; a fork lands on the same owner', () => {
    const fleet = buildFleet([
      t('m'),
      ws('w1', 'm', { worktreePath: '/wt/one' }),
      ws('w1-fork', 'w1', { worktreePath: '/wt/one' }),
      ws('w2', 'm', { status: 'running' }),
      ws('stray', 'nobody'),
    ]);
    const m = fleet[0]!;
    expect(m.workspaces).toHaveLength(2);
    const one = m.workspaces.find((w) => w.worktreePath === '/wt/one')!;
    expect(one.chatIds).toEqual(['w1', 'w1-fork']);
    expect(m.rollup).toMatchObject({ workspaces: 2, running: 1, idle: 1, urgency: 'running' });
    expect(fleetOwnerOf(fleet, 'w1-fork')?.id).toBe('m');
    expect(fleetOwnerOf(fleet, 'm')?.id).toBe('m');
    expect(fleetOwnerOf(fleet, 'stray')).toBeNull();
  });

  it('a workspace opened by an orchestrator with an orchestrator parent belongs to the nearer one', () => {
    const fleet = buildFleet([t('a'), t('b', { parentThreadId: 'a' }), ws('wb', 'b')]);
    expect(fleetOwnerOf(fleet, 'wb')?.id).toBe('b');
    expect(findFleetOrchestrator(fleet, 'a')!.workspaces).toEqual([]);
  });

  it('rolls up the most urgent status: blocked > running > idle; own status separate', () => {
    const fleet = buildFleet([
      t('a', { status: 'error', lastError: 'Usage limit' }),
      ws('wa', 'a', { status: 'running' }),
      ws('wb', 'a', {
        agentBlock: { reason: 'Which API?', source: 'reported', at: '2026-12-01T00:00:00.000Z' },
      }),
    ]);
    const a = fleet[0]!;
    expect(a).toMatchObject({ urgency: 'blocked', blockedReason: 'Usage limit' });
    expect(a.rollup).toMatchObject({ workspaces: 2, blocked: 1, running: 1, urgency: 'blocked' });
    expect(a.workspaces[0]!.blockedReason).toBe('Which API?');
  });

  it('counts pending peer notes across the chain', () => {
    const note = (id: string, delivered = false) => ({
      id,
      fromId: 'x',
      fromTitle: 'X',
      text: id,
      ts: '2026-12-01T00:00:00.000Z',
      ...(delivered ? { deliveredAt: '2026-12-01T00:01:00.000Z' } : {}),
    });
    const fleet = buildFleet([
      t('m', { peerNotes: [note('n1'), note('n0', true)], quotaContinuationIds: ['m2'] }),
      t('m2', { parentThreadId: 'm', peerNotes: [note('n2')] }),
    ]);
    expect(fleet[0]!.pendingNotes).toBe(2);
  });
});

describe('what counts as blocked', () => {
  const at = '2026-12-01T00:00:00.000Z';
  const report = { reason: 'PR #1 merged.', source: 'reported' as const, at };
  const pr = (prState: string) => ({ prUrl: 'https://github.com/o/r/pull/1', prState });
  const one = (over: Partial<FleetThread>) => buildFleet([t('m'), ws('w', 'm', over)])[0]!.workspaces[0]!;

  it('drops an old report once its pull request merged or closed', () => {
    for (const state of ['MERGED', 'CLOSED']) {
      const over = { agentBlock: report, ...pr(state) };
      expect(one(over)).toMatchObject({ urgency: 'idle', blockedReason: null });
      // list_chats and get_chat say the same.
      expect(agentBlockFields(over)).toEqual({ blockedReason: null, blockedSource: null });
      expect(chatBlockedSuffix(over)).toBe('');
    }
    const open = { agentBlock: report, ...pr('OPEN') };
    expect(one(open)).toMatchObject({ urgency: 'blocked', blockedReason: report.reason });
    expect(chatBlockedSuffix(open)).toContain('blocked:PR #1 merged.');
    expect(one({ agentBlock: report })).toMatchObject({ urgency: 'blocked' });
  });

  it('still counts a real block on a merged pull request', () => {
    const merged = pr('MERGED');
    expect(one({ agentBlock: { ...report, explicit: true }, ...merged })).toMatchObject({ urgency: 'blocked' });
    for (const source of ['ask_user', 'plan', 'permission', 'decision'] as const) {
      const over = { agentBlock: { reason: 'Which?', source, at }, ...merged };
      expect(one(over)).toMatchObject({ urgency: 'blocked', blockedReason: 'Which?' });
      expect(agentBlockFields(over)).toEqual({ blockedReason: 'Which?', blockedSource: source });
    }
    expect(one({ status: 'error', lastError: 'Usage limit', ...merged })).toMatchObject({
      urgency: 'blocked',
      blockedReason: 'Usage limit',
    });
  });
});

describe('orchestratorDisplayName', () => {
  it('appends "orchestrator" once', () => {
    expect(orchestratorDisplayName({ title: 'Reviews' })).toBe('Reviews orchestrator');
    expect(orchestratorDisplayName({ title: 'Release orchestrator' })).toBe('Release orchestrator');
    expect(orchestratorDisplayName({ title: ' ' })).toBe('Untitled orchestrator');
  });
});

describe('buildUnownedWorkspaces', () => {
  it('lists live workspaces no orchestrator owns, and none that one does', () => {
    const threads = [
      t('o1'),
      ws('mine', 'o1'),
      ws('loose', null as unknown as string),
      ws('loose-2nd-chat', null as unknown as string, { worktreePath: '/wt/loose' }),
      ws('gone', null as unknown as string, { status: 'archived' }),
      ws('orphan', 'archived-or-missing'),
    ];
    const unowned = buildUnownedWorkspaces(threads);
    expect(unowned.map((w) => w.title).sort()).toEqual(['loose', 'orphan']);
    expect(unowned.find((w) => w.title === 'loose')?.chatIds).toEqual(['loose', 'loose-2nd-chat']);
    // The same split buildFleet uses: o1 still owns its workspace.
    expect(buildFleet(threads)[0]!.workspaces.map((w) => w.title)).toEqual(['mine']);
  });
});

describe('orchestrators run from another app', () => {
  it('carry runFrom and how much is held for them', () => {
    const ext = { label: 'Codex', sessionKey: null, pid: 1, claimedAt: 'x', lastSeenAt: 'x' };
    const [node] = buildFleet([t('o', { externalHost: ext, queue: ['wake 1', 'wake 2'] }), ws('w', 'o')]);
    expect(node).toMatchObject({ runFrom: 'Codex', held: 2 });
    expect(node!.workspaces.map((w) => w.id)).toEqual(['w']);
    const [plain] = buildFleet([t('p', { queue: ['queued turn'] })]);
    expect(plain!.runFrom).toBeUndefined();
    expect(plain!.held).toBeUndefined();
  });
});

