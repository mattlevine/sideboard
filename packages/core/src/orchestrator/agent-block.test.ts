import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  sidebarParentSelectId,
  sidebarQuestionThreadId,
  sidebarRowAgentBlock,
  worktreeAgentBlock,
  visibleAgentBlock,
} from '../board/home-board.js';
import { planQuestionsSignature } from '../plan/ask-user.js';
import {
  createEmptyThread,
  invalidateThreadListCache,
  readThread,
  writeThread,
} from '../store/thread-store.js';
import type { MessagePart } from '../types/thread.js';
import {
  agentBlockAfterTurn,
  askBlockAfterLiveParts,
  clampBlockReason,
  decisionBlockFromInput,
  decisionBlockFromParts,
  dismissAskUserQuestion,
  makeAgentBlock,
  settleAgentBlock,
  stampPresentedDecision,
  syncAskUserBlockFromLive,
  writeAgentBlock,
} from './agent-block.js';

const askSignature = planQuestionsSignature([
  {
    question: 'Which API?',
    options: [{ label: 'REST' }, { label: 'GraphQL' }],
  },
]);

const askUser: MessagePart = {
  type: 'tool',
  id: 'q1',
  name: 'ask_user',
  status: 'done',
  input: {
    questions: [
      {
        question: 'Which API?',
        options: [{ label: 'REST' }, { label: 'GraphQL' }],
      },
    ],
  },
};

describe('decisionBlockFromParts', () => {
  it('blocks on the last ask_user and includes the question', () => {
    const block = decisionBlockFromParts([askUser], false, 't');
    expect(block).toEqual({
      source: 'ask_user',
      reason: 'Asked the user: Which API?',
      at: 't',
      onScreen: true,
      questionSignature: askSignature,
      questions: [
        {
          question: 'Which API?',
          header: undefined,
          multiSelect: false,
          options: [{ label: 'REST' }, { label: 'GraphQL' }],
        },
      ],
    });
  });

  it('does not treat an earlier ask_user as blocking after more work', () => {
    const later: MessagePart = {
      type: 'tool',
      id: 'r1',
      name: 'Read',
      status: 'done',
    };
    expect(decisionBlockFromParts([askUser, later], false)).toBeNull();
  });

  it('blocks on plan approval only when plan mode presented a plan', () => {
    const plan: MessagePart = {
      type: 'tool',
      id: 'p1',
      name: 'present_plan',
      status: 'done',
      input: { title: 'Ship blocked', content: '# Plan\nDo the thing.' },
    };
    expect(decisionBlockFromParts([plan], false)).toBeNull();
    expect(decisionBlockFromParts([plan], true, 't')).toEqual({
      source: 'plan',
      reason: 'Waiting for plan approval: Ship blocked',
      at: 't',
    });
    const later: MessagePart = { type: 'tool', id: 'r1', name: 'Read', status: 'done' };
    expect(decisionBlockFromParts([plan, later], true)).toBeNull();
  });

  it('lets a question win over a plan in the same turn', () => {
    const plan: MessagePart = {
      type: 'tool',
      id: 'p1',
      name: 'present_plan',
      status: 'done',
      input: { title: 'Ship', content: '# Plan' },
    };
    expect(decisionBlockFromParts([plan, askUser], true)?.source).toBe('ask_user');
  });
});

describe('agentBlockAfterTurn', () => {
  it('clears on failure and keeps a reported block when the turn just stops', () => {
    const reported = makeAgentBlock('reported', 'Need a Linear token', 't');
    expect(
      agentBlockAfterTurn({
        existing: reported,
        parts: [],
        planMode: false,
        failed: true,
      }),
    ).toBeNull();
    expect(
      agentBlockAfterTurn({
        existing: reported,
        parts: [],
        planMode: false,
        failed: false,
      }),
    ).toBe(reported);
  });

  it('does not restore an ask the user already skipped', () => {
    const stamped = {
      ...makeAgentBlock('ask_user', 'Asked the user: Which API?', 't'),
      questionSignature: askSignature,
    };
    expect(
      agentBlockAfterTurn({
        existing: stamped,
        parts: [askUser],
        planMode: false,
        failed: false,
        dismissedQuestionSignature: askSignature,
      }),
    ).toBeNull();
  });

  it('keeps stamped questions when the transcript tool has no input', () => {
    const questions = [
      {
        question: 'Which API?',
        options: [{ label: 'REST' }, { label: 'GraphQL' }],
      },
    ];
    const stamped = {
      ...makeAgentBlock('ask_user', 'Asked the user: Which API?', 't'),
      questionSignature: askSignature,
      questions,
    };
    const bare: MessagePart = {
      type: 'tool',
      id: 'q1',
      name: 'ask_user',
      status: 'done',
    };
    const next = agentBlockAfterTurn({
      existing: stamped,
      parts: [bare],
      planMode: false,
      failed: false,
    });
    expect(next?.questions).toEqual(questions);
    expect(next?.questionSignature).toBe(askSignature);
  });

  it('keeps an unanswered ask after a later tool and drops a question-less stamp', () => {
    const stamped = makeAgentBlock('ask_user', 'Asked the user: Which API?', 't');
    const later: MessagePart = { type: 'tool', id: 'r1', name: 'Read', status: 'done' };
    expect(
      agentBlockAfterTurn({
        existing: stamped,
        parts: [askUser, later],
        planMode: false,
        failed: false,
      })?.source,
    ).toBe('ask_user');
    expect(
      agentBlockAfterTurn({
        existing: stamped,
        parts: [later],
        planMode: false,
        failed: false,
      }),
    ).toBeNull();
    expect(
      agentBlockAfterTurn({
        existing: stamped,
        parts: [],
        planMode: false,
        failed: false,
      }),
    ).toBe(stamped);
  });

  it('does not replace a reported or permission block with an earlier ask', () => {
    const later: MessagePart = { type: 'tool', id: 'r1', name: 'Read', status: 'done' };
    const reported = makeAgentBlock('reported', 'Need a token', 't');
    const permission = makeAgentBlock('permission', 'Allow the edit?', 't');
    expect(
      agentBlockAfterTurn({
        existing: reported,
        parts: [askUser, later],
        planMode: false,
        failed: false,
      }),
    ).toBe(reported);
    expect(
      agentBlockAfterTurn({
        existing: permission,
        parts: [askUser],
        planMode: false,
        failed: false,
      }),
    ).toBe(permission);
  });

  it('does not keep a nested ask_user after a later top-level tool', () => {
    const later: MessagePart = { type: 'tool', id: 'r1', name: 'Read', status: 'done' };
    expect(
      agentBlockAfterTurn({
        existing: makeAgentBlock('ask_user', 'Asked the user: Which API?', 't'),
        parts: [{ ...askUser, parentId: 'task' }, later],
        planMode: false,
        failed: false,
      }),
    ).toBeNull();
  });
});

describe('askBlockAfterLiveParts', () => {
  const stamped = {
    ...makeAgentBlock('ask_user', 'Asked the user: Which API?', 't'),
    questionSignature: askSignature,
    questions: [
      {
        question: 'Which API?',
        options: [{ label: 'REST' }, { label: 'GraphQL' }],
      },
    ],
  };

  it('marks a stamped ask on-screen once live last tool is ask_user', () => {
    const next = askBlockAfterLiveParts(stamped, [askUser]);
    expect(next?.onScreen).toBe(true);
    expect(next?.questionSignature).toBe(askSignature);
    expect(next?.questions?.[0]?.question).toBe('Which API?');
  });

  it('builds the ask from live parts when nothing was stamped yet', () => {
    const next = askBlockAfterLiveParts(null, [askUser]);
    expect(next).toMatchObject({
      source: 'ask_user',
      onScreen: true,
      questionSignature: askSignature,
    });
  });

  it('keeps the ask on screen once a later live tool runs', () => {
    const later: MessagePart = {
      type: 'tool',
      id: 'r1',
      name: 'Read',
      status: 'running',
    };
    const next = askBlockAfterLiveParts({ ...stamped, onScreen: true }, [askUser, later]);
    expect(next?.onScreen).toBe(true);
    expect(next?.questionSignature).toBe(askSignature);
  });

  it('leaves a permission block alone when live last tool is not ask_user', () => {
    const permission = makeAgentBlock('permission', 'Allow the edit?', 't');
    const later: MessagePart = {
      type: 'tool',
      id: 'r1',
      name: 'Read',
      status: 'running',
    };
    expect(askBlockAfterLiveParts(permission, [later])).toBe(permission);
    expect(askBlockAfterLiveParts(permission, [askUser, later])).toBe(permission);
  });

  it('leaves a reported block alone when an earlier ask is still in the stream', () => {
    const reported = makeAgentBlock('reported', 'Need a token', 't');
    const later: MessagePart = { type: 'tool', id: 'r1', name: 'Read', status: 'running' };
    expect(askBlockAfterLiveParts(reported, [askUser, later])).toBe(reported);
  });

  it('does not stamp a skipped ask again', () => {
    expect(askBlockAfterLiveParts(null, [askUser], askSignature)).toBeNull();
    const later: MessagePart = { type: 'tool', id: 'r1', name: 'Read', status: 'running' };
    expect(askBlockAfterLiveParts(null, [askUser, later], askSignature)).toBeNull();
  });
});

describe('visibleAgentBlock', () => {
  it('hides an ask_user stamp until the picker is on screen', () => {
    const asking = {
      status: 'running' as const,
      agentBlock: {
        source: 'ask_user' as const,
        reason: 'Asked the user: Which API?',
        at: 't',
        questionSignature: askSignature,
      },
    };
    expect(visibleAgentBlock(asking)).toBeNull();
    expect(visibleAgentBlock({ ...asking, status: 'queued' })).toBeNull();
    expect(
      visibleAgentBlock({
        ...asking,
        agentBlock: { ...asking.agentBlock, onScreen: true },
      })?.reason,
    ).toBe('Asked the user: Which API?');
    expect(visibleAgentBlock({ ...asking, status: 'idle' })?.reason).toBe(
      'Asked the user: Which API?',
    );
    expect(
      visibleAgentBlock({
        status: 'running',
        agentBlock: { source: 'permission', reason: 'Allow the edit?', at: 't' },
      })?.reason,
    ).toBe('Allow the edit?');
    expect(
      visibleAgentBlock({
        status: 'running',
        agentBlock: {
          source: 'decision',
          reason: 'Acknowledge "Notes"',
          at: 't',
          decision: { kind: 'artifact', id: 'notes', title: 'Notes' },
        },
      })?.reason,
    ).toBe('Acknowledge "Notes"');
  });

  it('hides an ask after a later user message in that chat', () => {
    expect(
      visibleAgentBlock({
        status: 'idle',
        agentBlock: {
          source: 'ask_user',
          reason: 'Asked the user: Which API?',
          at: '2026-10-20T00:01:00.000Z',
          questionSignature: askSignature,
        },
        messages: [
          { role: 'user', ts: '2026-10-20T00:02:00.000Z' },
        ],
      }),
    ).toBeNull();
  });

  it('hides an ask the chat already skipped and keeps a newer one', () => {
    const skipped = {
      source: 'ask_user' as const,
      reason: 'Asked the user: Which API?',
      at: 't',
      questionSignature: askSignature,
    };
    expect(
      visibleAgentBlock({
        status: 'idle',
        agentBlock: skipped,
        dismissedQuestionSignature: askSignature,
      }),
    ).toBeNull();
    expect(
      visibleAgentBlock({
        status: 'idle',
        agentBlock: { ...skipped, questionSignature: 'other' },
        dismissedQuestionSignature: askSignature,
      })?.reason,
    ).toBe('Asked the user: Which API?');
    expect(
      worktreeAgentBlock([
        {
          status: 'idle',
          agentBlock: skipped,
          dismissedQuestionSignature: askSignature,
        },
        {
          status: 'idle',
          agentBlock: { source: 'reported', reason: 'Need a token', at: 'u' },
        },
      ])?.reason,
    ).toBe('Need a token');
  });
});

describe('presented decisions', () => {
  const artifact: MessagePart = {
    type: 'tool',
    id: 'a1',
    name: 'mcp__sideboard__present_artifact',
    status: 'done',
    input: {
      needs_decision: true,
      title: 'Notes',
      type: 'html',
      artifact_id: 'notes',
      content: '<p>Hello <b>there</b></p><script>nope</script>',
    },
  };
  const later: MessagePart = { type: 'tool', id: 'r1', name: 'Read', status: 'done' };

  it('builds an artifact mark and ignores a pane that did not ask', () => {
    expect(decisionBlockFromInput('artifact', { title: 'Notes', type: 'markdown', content: '# Notes' })).toBeNull();
    expect(decisionBlockFromInput('artifact', artifact.input ?? {}, 't')).toMatchObject({
      source: 'decision',
      reason: 'Acknowledge "Notes"',
      at: 't',
      decision: {
        kind: 'artifact',
        id: 'notes',
        title: 'Notes',
        mode: 'html',
        summary: 'Hello there',
      },
    });
  });

  it('builds schema fields the phone can submit', () => {
    const block = decisionBlockFromInput('schema', {
      needs_decision: true,
      title: 'Publish post',
      mode: 'form',
      pane_id: 'post',
      resource: {
        schema: {
          type: 'object',
          required: ['title'],
          properties: {
            title: { type: 'string', title: 'Title' },
            status: { type: 'string', enum: ['draft', 'live'] },
            body: { type: 'object' },
          },
        },
      },
      record: { id: '1', data: { title: 'Hello', status: 'draft' } },
    }, 't');
    expect(block?.decision?.fields).toEqual([
      { name: 'title', label: 'Title', type: 'string', required: true, value: 'Hello' },
      { name: 'status', label: 'Status', type: 'string', value: 'draft', options: ['draft', 'live'] },
    ]);
    expect(block?.reason).toBe('Complete "Publish post"');
  });

  it('keeps required fields when the phone row is capped', () => {
    const properties: Record<string, { type: string; title: string }> = {
      body: { type: 'object', title: 'Body' },
      slug: { type: 'string', title: 'Slug' },
    };
    for (const name of ['a', 'b', 'c', 'd', 'e', 'f']) properties[name] = { type: 'string', title: name.toUpperCase() };
    const decision = decisionBlockFromInput('schema', {
      needs_decision: true,
      title: 'Publish post',
      resource: { schema: { type: 'object', required: ['slug'], properties } },
    })?.decision;
    expect(decision?.fields?.map((field) => field.name)).toEqual(['slug', 'a', 'b', 'c', 'd', 'e']);
    expect(decision?.fields?.[0]?.required).toBe(true);
    expect(decision?.omitted).toEqual(['F']);
  });

  it('keeps a marked decision after a later tool and drops an unmarked present', () => {
    expect(agentBlockAfterTurn({
      existing: null,
      parts: [artifact, later],
      planMode: false,
      failed: false,
    })?.decision?.id).toBe('notes');
    expect(agentBlockAfterTurn({
      existing: makeAgentBlock('decision', 'Acknowledge "Notes"', 't'),
      parts: [{ ...artifact, input: { title: 'Notes', type: 'html', content: '<p>Hello</p>' } }],
      planMode: false,
      failed: false,
    })).toBeNull();
    expect(agentBlockAfterTurn({
      existing: {
        ...makeAgentBlock('decision', 'Acknowledge "Notes"', 't'),
        decision: { kind: 'artifact', id: 'notes', title: 'Notes' },
      },
      parts: [],
      planMode: false,
      failed: false,
    })?.decision?.id).toBe('notes');
    expect(agentBlockAfterTurn({
      existing: {
        ...makeAgentBlock('decision', 'Acknowledge "Notes"', 't'),
        decision: { kind: 'artifact', id: 'notes', title: 'Notes' },
      },
      parts: [artifact],
      planMode: false,
      failed: true,
    })).toBeNull();
  });

  it('lets an ask or a permission outrank the mark', () => {
    expect(agentBlockAfterTurn({
      existing: null,
      parts: [artifact, askUser],
      planMode: false,
      failed: false,
    })?.source).toBe('ask_user');
    const permission = makeAgentBlock('permission', 'Allow the edit?', 't');
    expect(agentBlockAfterTurn({
      existing: permission,
      parts: [artifact],
      planMode: false,
      failed: false,
    })).toBe(permission);
  });

  it('keeps an ask whose choices live only on the block', () => {
    const ask = {
      ...makeAgentBlock('ask_user', 'Asked the user: Which API?', 't'),
      onScreen: true,
      questions: [{ question: 'Which API?', options: [{ label: 'REST' }] }],
    };
    expect(agentBlockAfterTurn({
      existing: ask,
      parts: [artifact],
      planMode: false,
      failed: false,
    })).toBe(ask);
  });

  it('does not treat a nested present as the decision', () => {
    expect(agentBlockAfterTurn({
      existing: null,
      parts: [{ ...artifact, parentId: 'parent' }],
      planMode: false,
      failed: false,
    })).toBeNull();
  });

  it('stamps the calling thread and leaves a permission prompt in place', () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'sideboard-decision-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    invalidateThreadListCache();
    try {
      const thread = createEmptyThread({
        title: 'decide',
        sourceType: 'branch',
        sourceRef: 'main',
        branchName: 'thread/decide',
        worktreePath: '/tmp/decide',
        repoPath: '/tmp/repo',
        agent: 'claude',
      });
      writeThread(thread);
      stampPresentedDecision(thread.id, 'artifact', {
        needs_decision: true,
        title: 'Notes',
        type: 'markdown',
        content: 'Ship the notes.',
        artifact_id: 'notes',
      });
      expect(readThread(thread.id)?.agentBlock).toMatchObject({
        source: 'decision',
        reason: 'Acknowledge "Notes"',
        decision: { kind: 'artifact', id: 'notes', title: 'Notes', summary: 'Ship the notes.' },
      });
      writeAgentBlock(thread.id, makeAgentBlock('permission', 'Allow the edit?'));
      stampPresentedDecision(thread.id, 'artifact', {
        needs_decision: true,
        title: 'Other',
        type: 'markdown',
        content: 'nope',
        artifact_id: 'other',
      });
      expect(readThread(thread.id)?.agentBlock?.source).toBe('permission');
      writeAgentBlock(thread.id, {
        ...makeAgentBlock('ask_user', 'Asked the user: Which API?'),
        onScreen: true,
        questions: [{ question: 'Which API?', options: [{ label: 'REST' }] }],
      });
      stampPresentedDecision(thread.id, 'artifact', {
        needs_decision: true,
        title: 'Notes',
        type: 'markdown',
        content: 'Ship the notes.',
        artifact_id: 'notes',
      });
      expect(readThread(thread.id)?.agentBlock?.source).toBe('ask_user');
      expect(readThread(thread.id)?.agentBlock?.questions?.[0]?.question).toBe('Which API?');
      stampPresentedDecision(thread.id, 'artifact', { title: 'Quiet', type: 'markdown', content: 'x' });
      expect(readThread(thread.id)?.agentBlock?.source).toBe('ask_user');
    } finally {
      invalidateThreadListCache();
      vi.unstubAllEnvs();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });
});

describe('dismissAskUserQuestion', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-ask-dismiss-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    invalidateThreadListCache();
  });

  afterEach(() => {
    invalidateThreadListCache();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function persist() {
    const thread = createEmptyThread({
      title: 'ask',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/ask',
      worktreePath: '/tmp/ask',
      repoPath: '/tmp/repo',
      agent: 'claude',
    });
    writeThread(thread);
    return thread;
  }

  it('clears the sidebar ask and keeps the skip so the turn end cannot restore it', () => {
    const thread = persist();
    writeAgentBlock(thread.id, {
      ...makeAgentBlock('ask_user', 'Asked the user: Which API?'),
      questionSignature: askSignature,
    });
    dismissAskUserQuestion(thread.id, askSignature);
    expect(readThread(thread.id)?.agentBlock).toBeNull();
    expect(readThread(thread.id)?.dismissedQuestionSignature).toBe(askSignature);
    settleAgentBlock(thread.id, [askUser], false);
    expect(readThread(thread.id)?.agentBlock).toBeNull();
  });

  it('leaves a reported block in place', () => {
    const thread = persist();
    writeAgentBlock(thread.id, makeAgentBlock('reported', 'Need a token'));
    dismissAskUserQuestion(thread.id, askSignature);
    expect(readThread(thread.id)?.agentBlock?.source).toBe('reported');
    expect(readThread(thread.id)?.dismissedQuestionSignature).toBe(askSignature);
  });

  it('marks a live ask on-screen and keeps it after a later tool', () => {
    const thread = persist();
    writeAgentBlock(thread.id, {
      ...makeAgentBlock('ask_user', 'Asked the user: Which API?'),
      questionSignature: askSignature,
    });
    syncAskUserBlockFromLive(thread.id, [askUser]);
    expect(readThread(thread.id)?.agentBlock?.onScreen).toBe(true);
    syncAskUserBlockFromLive(thread.id, [
      askUser,
      { type: 'tool', id: 'r1', name: 'Read', status: 'running' },
    ]);
    expect(readThread(thread.id)?.agentBlock?.onScreen).toBe(true);
    expect(readThread(thread.id)?.agentBlock?.source).toBe('ask_user');
  });

  it('does not restore a skipped ask on the next live tool', () => {
    const thread = persist();
    writeAgentBlock(thread.id, {
      ...makeAgentBlock('ask_user', 'Asked the user: Which API?'),
      questionSignature: askSignature,
      onScreen: true,
    });
    dismissAskUserQuestion(thread.id, askSignature);
    syncAskUserBlockFromLive(thread.id, [
      askUser,
      { type: 'tool', id: 'r1', name: 'Read', status: 'running' },
    ]);
    expect(readThread(thread.id)?.agentBlock).toBeNull();
  });

  it('keeps a reported block when a later live tool follows an ask', () => {
    const thread = persist();
    writeAgentBlock(thread.id, makeAgentBlock('reported', 'Need a token'));
    syncAskUserBlockFromLive(thread.id, [
      askUser,
      { type: 'tool', id: 'r1', name: 'Read', status: 'running' },
    ]);
    expect(readThread(thread.id)?.agentBlock?.source).toBe('reported');
    expect(readThread(thread.id)?.agentBlock?.reason).toBe('Need a token');
  });
});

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

describe('clampBlockReason', () => {
  it('collapses whitespace and caps length', () => {
    expect(clampBlockReason('  need\naccess  ')).toBe('need access');
    expect(clampBlockReason('x'.repeat(300)).endsWith('…')).toBe(true);
    expect(clampBlockReason('x'.repeat(300)).length).toBe(240);
  });
});
