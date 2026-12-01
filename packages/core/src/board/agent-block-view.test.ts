import { describe, expect, it } from 'vitest';
import { planQuestionsSignature } from '../plan/ask-user.js';
import {
  sidebarParentSelectId,
  sidebarQuestionThreadId,
  sidebarRowAgentBlock,
  worktreeAgentBlock,
} from './home-board.js';

const askSignature = planQuestionsSignature([
  {
    question: 'Which API?',
    options: [{ label: 'REST' }, { label: 'GraphQL' }],
  },
]);

describe('sidebarRowAgentBlock', () => {
  const asked = {
    id: 'asked',
    status: 'idle' as const,
    agentBlock: {
      source: 'ask_user' as const,
      reason: 'Asked the user: Which API?',
      at: 'u',
      questionSignature: askSignature,
    },
  };
  const reported = {
    id: 'reported',
    status: 'idle' as const,
    agentBlock: {
      source: 'reported' as const,
      reason: 'Need a Linear token',
      at: 'u',
    },
  };
  const other = { id: 'other', status: 'idle' as const, agentBlock: null };

  it('rolls up a closed worktree and matches the open chat', () => {
    expect(
      sidebarRowAgentBlock([other, asked], { active: false, selectedId: null })?.reason,
    ).toBe('Asked the user: Which API?');
    expect(
      sidebarRowAgentBlock([other, asked], { active: true, selectedId: 'other' }),
    ).toBeNull();
    expect(
      sidebarRowAgentBlock([other, asked], { active: true, selectedId: 'asked' })?.reason,
    ).toBe('Asked the user: Which API?');
  });

  it('skips reported notify_orchestrator blocks (coordinator, not user)', () => {
    expect(
      sidebarRowAgentBlock([other, reported], { active: false, selectedId: null }),
    ).toBeNull();
    expect(
      sidebarRowAgentBlock([other, reported], { active: true, selectedId: 'reported' }),
    ).toBeNull();
  });
});

describe('sidebarParentSelectId', () => {
  const asked = {
    id: 'asked',
    status: 'idle' as const,
    agentBlock: {
      source: 'ask_user' as const,
      reason: 'Asked the user: Which API?',
      at: 'u',
      questionSignature: askSignature,
    },
  };
  const primary = { id: 'primary', status: 'idle' as const, agentBlock: null };

  it('opens the asking chat only while the worktree row is closed', () => {
    expect(sidebarParentSelectId([primary, asked], 'primary', { active: false })).toBe('asked');
    expect(sidebarParentSelectId([primary, asked], 'primary', { active: true })).toBe('primary');
  });
});

describe('sidebarQuestionThreadId', () => {
  it('opens the chat that asked instead of the primary row', () => {
    const asked = {
      id: 'asked',
      status: 'idle' as const,
      agentBlock: {
        source: 'ask_user' as const,
        reason: 'Asked the user: Which API?',
        at: 'u',
        questionSignature: askSignature,
      },
    };
    const primary = { id: 'primary', status: 'idle' as const, agentBlock: null };
    expect(sidebarQuestionThreadId([primary, asked], 'primary')).toBe('asked');
    expect(sidebarQuestionThreadId([primary], 'primary')).toBe('primary');
  });
});

describe('worktreeAgentBlock', () => {
  it('surfaces a blocked sibling ahead of a working one and hides errors', () => {
    expect(
      worktreeAgentBlock([
        { status: 'running', agentBlock: null },
        {
          status: 'idle',
          agentBlock: { source: 'reported', reason: 'Need a token', at: 't' },
        },
      ])?.reason,
    ).toBe('Need a token');
    expect(
      worktreeAgentBlock([
        {
          status: 'error',
          agentBlock: { source: 'reported', reason: 'Need a token', at: 't' },
        },
      ]),
    ).toBeNull();
  });
});
