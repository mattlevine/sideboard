import { describe, expect, it } from 'vitest';
import type { WaterfallChain } from '../order/order-model.js';
import type { OrderBoard } from '../order/order-board.js';
import {
  agentsRosterActivityPreview,
  agentsRosterNeedsYouLine,
  agentsRosterPlanStep,
  ownerPlanBoard,
  sortAgentsRosterChildren,
} from './agents-roster.js';

function child(partial: {
  id: string;
  title?: string;
  worktreePath?: string;
  sourceType?: string;
  sourceRef?: string;
  repoPath?: string;
  prUrl?: string | null;
  prTitle?: string | null;
  messages?: Array<{ role: 'user' | 'agent'; text: string; ts?: string }>;
  lastError?: string | null;
  status?: string;
}) {
  return {
    id: partial.id,
    title: partial.title ?? partial.id,
    sourceType: partial.sourceType ?? 'branch',
    sourceRef: partial.sourceRef ?? 'main',
    repoPath: partial.repoPath ?? '/tmp/repo',
    worktreePath: partial.worktreePath ?? `/tmp/wt/${partial.id}`,
    prUrl: partial.prUrl ?? null,
    prState: null,
    prTitle: partial.prTitle ?? null,
    status: partial.status ?? 'idle',
    parentThreadId: 'orch-1',
    messages: (partial.messages ?? []).map((m, i) => ({
      role: m.role,
      text: m.text,
      ts: m.ts ?? `2026-01-01T00:00:0${i}.000Z`,
    })),
    lastError: partial.lastError ?? null,
  };
}

describe('ownerPlanBoard', () => {
  it('returns the plan owned by this orchestration chat', () => {
    const board: OrderBoard = {
      plans: [
        {
          plan: {
            id: 'p1',
            ownerThreadId: 'orch-1',
            title: 'Ship',
            summary: '',
            goal: '',
            status: 'active',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          chains: [],
        },
        {
          plan: {
            id: 'p2',
            ownerThreadId: 'other',
            title: 'Other',
            summary: '',
            goal: '',
            status: 'draft',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          chains: [],
        },
      ],
    };
    expect(ownerPlanBoard(board, 'orch-1')?.plan.id).toBe('p1');
    expect(ownerPlanBoard(board, 'missing')).toBeNull();
  });
});

describe('agentsRosterPlanStep', () => {
  const chains: WaterfallChain[] = [
    {
      nodes: [
        {
          key: 'workspace:/tmp/wt/api',
          label: 'API checkout',
          kind: 'workspace',
          ref: '/tmp/wt/api',
          depth: 0,
          incoming: [],
          chatId: 'child-api',
        },
        {
          key: 'workspace:/tmp/wt/web',
          label: 'Web UI',
          kind: 'workspace',
          ref: '/tmp/wt/web',
          depth: 1,
          incoming: [
            {
              edgeId: 'e1',
              fromKey: 'workspace:/tmp/wt/api',
              gate: 'in-main',
              hold: 'start',
              met: false,
              marked: false,
              detail: '',
              fromLabel: 'API checkout',
              note: '',
            },
          ],
        },
      ],
    },
  ];

  it('matches by chatId and returns label + state', () => {
    const step = agentsRosterPlanStep(chains, child({ id: 'child-api', title: 'api' }));
    expect(step?.label).toBe('API checkout');
    expect(step?.depth).toBe(0);
    expect(step?.state).toBe('Waiting on main');
  });

  it('matches by worktree path and reports waiting state', () => {
    const step = agentsRosterPlanStep(
      chains,
      child({ id: 'child-web', title: 'web', worktreePath: '/tmp/wt/web' }),
    );
    expect(step?.label).toBe('Web UI');
    expect(step?.state).toBe('Waiting to start');
    expect(step?.depth).toBe(1);
  });

  it('returns null when the child is not on the plan', () => {
    expect(agentsRosterPlanStep(chains, child({ id: 'orphan' }))).toBeNull();
  });
});

describe('agentsRosterActivityPreview', () => {
  it('prefers the latest visible message from slim data', () => {
    expect(
      agentsRosterActivityPreview(
        child({
          id: 'a',
          messages: [
            { role: 'user', text: 'go' },
            { role: 'agent', text: 'Opened the PR and left a short summary.' },
          ],
        }),
      ),
    ).toBe('Opened the PR and left a short summary.');
  });

  it('shows lastError when settled', () => {
    expect(
      agentsRosterActivityPreview(
        child({
          id: 'a',
          status: 'error',
          lastError: 'Agent exited with code 1',
          messages: [{ role: 'agent', text: 'earlier' }],
        }),
      ),
    ).toBe('Agent exited with code 1');
  });
});

describe('agentsRosterNeedsYouLine', () => {
  it('prefixes Needs you for person attention and Blocked for reported', () => {
    expect(agentsRosterNeedsYouLine('Which API?')).toBe('Needs you · Which API?');
    expect(agentsRosterNeedsYouLine('Need a token', undefined, 'reported')).toBe(
      'Blocked · Need a token',
    );
    expect(agentsRosterNeedsYouLine('  ')).toBeNull();
  });
});

describe('sortAgentsRosterChildren', () => {
  it('orders by plan depth then title', () => {
    const chains: WaterfallChain[] = [
      {
        nodes: [
          {
            key: 'workspace:b',
            label: 'B',
            kind: 'workspace',
            ref: '/tmp/wt/b',
            depth: 1,
            incoming: [],
          },
          {
            key: 'workspace:a',
            label: 'A',
            kind: 'workspace',
            ref: '/tmp/wt/a',
            depth: 0,
            incoming: [],
          },
        ],
      },
    ];
    const rows = sortAgentsRosterChildren(
      [
        child({ id: 'b', title: 'B', worktreePath: '/tmp/wt/b' }),
        child({ id: 'a', title: 'A', worktreePath: '/tmp/wt/a' }),
        child({ id: 'z', title: 'Z' }),
      ],
      chains,
    );
    expect(rows.map((r) => r.id)).toEqual(['a', 'b', 'z']);
  });
});
