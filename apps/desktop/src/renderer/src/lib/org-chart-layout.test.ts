import { describe, expect, it } from 'vitest';
import type { Thread } from '@sideboard-ai/core';
import { buildOrgChartLayout, orgCardStatus, type OrgChartCard } from './org-chart-layout';

let n = 0;
function orch(id: string, over: Partial<Thread> = {}): Thread {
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
    createdAt: `2026-12-01T00:${String(Math.floor(n / 60)).padStart(2, '0')}:${String(n % 60).padStart(2, '0')}.000Z`,
    agent: 'claude',
    messages: [],
    queue: [],
    // A parented orchestration fixture is a create_orchestrator sub-orchestrator (forks opt out with subOrchestrator: false).
    ...(over.parentThreadId && (over.sourceType ?? 'orchestration') === 'orchestration' ? { subOrchestrator: true } : {}),
    ...over,
  } as Thread;
}
const ws = (id: string, parent: string, over: Partial<Thread> = {}) =>
  orch(id, { sourceType: 'branch', repoPath: '/r', worktreePath: `/wt/${id}`, parentThreadId: parent, ...over });

const titles = (cards: OrgChartCard[]): string[] => cards.map((c) => c.title);

/** Shaped like scripts/seed-dev-org.mjs. */
function seeded(): Thread[] {
  return [
    orch('sync', { title: 'Phone sync' }),
    ws('s1', 'sync', { status: 'running' }),
    ws('s1-codex', 'sync', { worktreePath: '/wt/s1', agent: 'codex' }),
    ws('s1-fork', 's1', { title: 'sync: conflict banner (fork, CRDT merge)' }),
    ws('s2', 'sync'),
    ws('s3', 'sync', { status: 'error', lastError: 'tests failed' }),
    ws('s4', 'sync'),
    orch('review', {
      title: 'Review queue',
      agentBlock: { source: 'ask_user', reason: 'Which PR first?', at: '2026-12-01T01:00:00.000Z' },
    } as Partial<Thread>),
    orch('billing', { title: 'Billing v2' }),
    orch('migr', { title: 'Billing migrations', parentThreadId: 'billing' }),
    ws('m1', 'migr'),
    orch('backfill', { title: 'Backfill', parentThreadId: 'migr' }),
    orch('rel', { title: 'Release', quotaContinuationIds: ['rel2'] }),
    orch('rel2', { title: 'Release', parentThreadId: 'rel', quotaContinuedFromId: 'rel', agent: 'codex' }),
  ];
}

describe('buildOrgChartLayout', () => {
  it('lays out top-level orchestrators → sub-orchestrators → workspaces from the org tree', () => {
    const layout = buildOrgChartLayout(seeded());
    expect(titles(layout.roots)).toEqual([
      'Phone sync orchestrator',
      'Review queue orchestrator',
      'Billing v2 orchestrator',
      'Release orchestrator',
    ]);
    // 4 top-level + 2 sub-orchestrators; sync's 5 checkouts + migrations' 1.
    expect(layout).toMatchObject({ orchestrators: 6, workspaces: 6 });
  });

  it('collapses a quota chain to one card at the tip', () => {
    const rel = buildOrgChartLayout(seeded()).roots[3]!;
    expect(rel).toMatchObject({ id: 'rel2', key: 'rel', continued: 1, agent: 'Codex' });
  });

  it('orders the dot blocked > error > running > idle and shows the reason', () => {
    const [sync, review] = buildOrgChartLayout(seeded()).roots;
    expect(review).toMatchObject({ status: 'blocked', blockedReason: 'Which PR first?' });
    expect(sync!.workspaces.map((w) => w.status)).toEqual(['error', 'running', 'idle']);
    expect(sync!.workspaces[0]).toMatchObject({ blockedReason: 'tests failed' });
    // Across chats on one checkout, a waiting ask outranks a failed sibling.
    const card = buildOrgChartLayout([
      orch('o'),
      ws('a', 'o', { status: 'error', lastError: 'boom' }),
      ws('b', 'o', {
        worktreePath: '/wt/a',
        agentBlock: { source: 'plan', reason: 'Approve plan', at: '2026-12-01T00:00:00.000Z' },
      } as Partial<Thread>),
    ]).roots[0]!;
    // The reason line's hover card is the chat that asked, not just the checkout's newest chat.
    expect(card.workspaces[0]).toMatchObject({ status: 'blocked', blockedReason: 'Approve plan', blockedId: 'b' });
    expect(card.workspaces[0]!.agents.map((a) => a.status)).toEqual(['error', 'blocked']);
    expect(orgCardStatus(orch('q', { status: 'queued' })).status).toBe('running');
  });

  it('puts sibling chats on a checkout on one card as its agents; a fork is its own workspace', () => {
    const sync = buildOrgChartLayout(seeded(), new Set(['sync:ws'])).roots[0]!;
    const s1 = sync.workspaces.find((w) => w.key === '/wt/s1')!;
    expect(s1.agents.map((a) => a.agent).sort()).toEqual(['Claude', 'Codex']);
    expect(sync.workspaces.map((w) => w.title)).toContain('sync: conflict banner (fork, CRDT merge)');
  });

  it('caps long workspace lists with "+N more" until expanded', () => {
    const sync = buildOrgChartLayout(seeded()).roots[0]!;
    // s1 (+ codex sibling), fork, s2, s3, s4 → 5 checkouts, 3 shown.
    expect(sync.workspaces).toHaveLength(3);
    expect(sync).toMatchObject({ moreWorkspaces: 2, workspacesToggle: 'sync:ws', workspacesOpen: false });
    const open = buildOrgChartLayout(seeded(), new Set(['sync:ws'])).roots[0]!;
    expect(open).toMatchObject({ moreWorkspaces: 0, workspacesOpen: true });
    expect(open.workspaces).toHaveLength(5);
  });

  it('starts deeper levels collapsed with a hidden count; a toggle or Expand all opens them', () => {
    const billing = buildOrgChartLayout(seeded()).roots[2]!;
    const migr = billing.orchestrators[0]!;
    expect(migr.title).toBe('Billing migrations orchestrator');
    // Depth 1: reports and workspaces start collapsed.
    expect(migr).toMatchObject({ orchestratorsOpen: false, hiddenOrchestrators: 1, orchestrators: [] });
    expect(migr).toMatchObject({ workspaces: [], moreWorkspaces: 1, workspacesToggle: 'migr:ws' });

    const toggled = buildOrgChartLayout(seeded(), new Set(['migr:orgs'])).roots[2]!;
    expect(titles(toggled.orchestrators[0]!.orchestrators)).toEqual(['Backfill orchestrator']);

    const all = buildOrgChartLayout(seeded(), new Set(), true).roots[2]!.orchestrators[0]!;
    expect(all).toMatchObject({ orchestratorsOpen: true, workspacesOpen: true, moreWorkspaces: 0 });
    // Under Expand all, a card's own toggle still collapses it.
    const fewer = buildOrgChartLayout(seeded(), new Set(['migr:orgs', 'migr:ws']), true).roots[2]!;
    expect(fewer.orchestrators[0]).toMatchObject({ orchestratorsOpen: false, workspacesOpen: false, hiddenOrchestrators: 1 });
  });

  it('collapses a top-level card when its toggle is flipped', () => {
    const billing = buildOrgChartLayout(seeded(), new Set(['billing:orgs'])).roots[2]!;
    expect(billing).toMatchObject({ orchestrators: [], hiddenOrchestrators: 2, orchestratorsOpen: false });
  });

  it('returns no roots with no orchestrators', () => {
    expect(buildOrgChartLayout([ws('w', 'none')]).roots).toEqual([]);
  });
});
