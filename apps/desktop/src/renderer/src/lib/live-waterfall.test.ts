import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Thread } from '@sideboard-ai/core';
import type { OrderBoard, OrderPlanBoard } from '@sideboard/order-view';
import { ownedPlanPane, planForChat, refreshLiveWaterfall } from './live-waterfall';
import { PLAN_PANE_ID } from './right-pane';

function planBoard(ownerThreadId: string, title: string): OrderPlanBoard {
  return {
    plan: {
      id: `plan-${ownerThreadId}`,
      ownerThreadId,
      title,
      summary: '',
      goal: '',
      status: 'draft',
      updatedAt: '2026-12-13T00:00:00.000Z',
    },
    chains: [],
  };
}

function chat(partial: Partial<Thread> & { id: string }): Thread {
  return {
    title: partial.id,
    status: 'idle',
    sourceType: 'branch',
    sourceRef: '',
    branchName: '',
    worktreePath: '/tmp/x',
    repoPath: '/tmp/repo',
    agent: 'claude',
    messages: [],
    queue: [],
    attachments: [],
    parentThreadId: null,
    createdAt: '2026-12-13T00:00:00.000Z',
    updatedAt: '2026-12-13T00:00:00.000Z',
    ...partial,
  } as Thread;
}

const lead = chat({ id: 'lead', sourceType: 'orchestration', repoPath: '__global__' });
const other = chat({ id: 'other-orch', sourceType: 'orchestration', repoPath: '__global__' });
const worker = chat({ id: 'worker', parentThreadId: 'lead' });
const byId = new Map([lead, other, worker].map((t) => [t.id, t]));
const getThread = async (id: string) => byId.get(id) ?? null;

describe('ownedPlanPane', () => {
  it('is the live plan tab for the orchestration chat that owns the plan', () => {
    const board: OrderBoard = { plans: [planBoard('lead', 'Ship the relay')] };
    const pane = ownedPlanPane(board, lead);
    expect(pane).toMatchObject({ id: PLAN_PANE_ID, title: 'Ship the relay', kind: 'html', source: 'tool' });
    expect(pane?.content).toContain('<');
  });

  it('is null for an orchestration chat that owns no plan', () => {
    const board: OrderBoard = { plans: [planBoard('lead', 'Ship the relay')] };
    expect(ownedPlanPane(board, other)).toBeNull();
    expect(ownedPlanPane({ plans: [] }, lead)).toBeNull();
  });
});

describe('planForChat', () => {
  it("never shows another orchestrator's plan in an orchestration chat that owns none", async () => {
    const board: OrderBoard = { plans: [planBoard('lead', 'Lead plan')] };
    expect(await planForChat(board, 'other-orch', getThread)).toBeNull();
  });

  it("follows a worker chat to its orchestrator's plan", async () => {
    const board: OrderBoard = { plans: [planBoard('other-orch', 'Other'), planBoard('lead', 'Lead plan')] };
    expect((await planForChat(board, 'worker', getThread))?.plan.title).toBe('Lead plan');
  });

  it('falls back to the only plan for a chat with no owner in its chain', async () => {
    const loose = chat({ id: 'loose' });
    const board: OrderBoard = { plans: [planBoard('lead', 'Lead plan')] };
    const lookup = async (id: string) => (id === 'loose' ? loose : null);
    expect((await planForChat(board, 'loose', lookup))?.plan.title).toBe('Lead plan');
    expect(await planForChat({ plans: [] }, 'loose', lookup)).toBeNull();
  });
});

describe('refreshLiveWaterfall', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('carries the plan title, so a set_plan retitle shows with the live diagram', async () => {
    const getThread = vi.fn(async (id: string) => byId.get(id) ?? null);
    vi.stubGlobal('window', {
      sideboard: { listOrder: async () => ({ plans: [planBoard('lead', 'Renamed plan')], edges: [], marks: [] }), getThread },
    });
    const live = await refreshLiveWaterfall('lead');
    expect(live?.title).toBe('Renamed plan');
    expect(live?.html).toContain('<');
    // planForChat and the "you" mark share one read of the chat.
    expect(getThread).toHaveBeenCalledTimes(1);
  });
});
