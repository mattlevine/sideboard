import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CompletionCheck } from '../types/completion-check.js';
import type { Thread } from '../types/thread.js';

const store = new Map<string, Thread>();

vi.mock('../store/thread-store.js', () => ({
  readThread: (id: string) => store.get(id) ?? null,
  updateThread: (id: string, patch: Partial<Thread>) => {
    const next = { ...store.get(id)!, ...patch };
    store.set(id, next);
    return next;
  },
}));

vi.mock('../threads/chat-tabs.js', () => ({
  threadsSharingWorktree: (path: string) =>
    [...store.values()].filter((t) => t.worktreePath === path && t.status !== 'archived'),
}));

vi.mock('./review-agent.js', () => ({
  chooseReviewAgent: vi.fn(async () => ({ agent: 'codex', note: '' })),
  reviewAuthor: vi.fn(() => ({ agent: 'claude' })),
}));

import { chooseReviewAgent } from './review-agent.js';
import {
  COMPLETION_SEND_BACK_LIMIT,
  chooseChecker,
  SEND_BACK_LEAD,
  completionCriteria,
  nextCompletionCheck,
  parseCompletionVerdict,
  runCompletionCheckOnPr,
  runCompletionRecheck,
  shouldRecheckAfterTurn,
  shouldStartCompletionCheck,
  type CompletionCheckDeps,
} from './completion-check.js';

const PR = 'https://github.com/o/r/pull/7';

function chat(over: Partial<Thread>): Thread {
  return {
    id: 'worker',
    title: 'Task',
    sourceType: 'branch',
    sourceRef: 'main',
    branchName: 'b',
    worktreePath: '/wt',
    repoPath: '/repo',
    agent: 'claude',
    model: null,
    effort: 'high',
    fast: false,
    planMode: false,
    sessionId: null,
    autonomy: 'default',
    sourceIsFork: false,
    status: 'idle',
    queue: [],
    parentThreadId: 'orch',
    devPort: null,
    prUrl: PR,
    prTitle: null,
    prState: 'OPEN',
    stackId: null,
    stackLayer: null,
    userSetTitle: false,
    createdAt: '2026-12-21T00:00:00.000Z',
    updatedAt: '2026-12-21T00:00:00.000Z',
    messages: [],
    attachments: [],
    ...over,
  } as Thread;
}

describe('completionCriteria', () => {
  it('reads a "Done when:" paragraph and stops at the next label', () => {
    const brief = 'Goal: ship X.\n\nDone when: the tab shows Y,\nand Z is tested.\n\nTest: run it.';
    expect(completionCriteria(brief)).toEqual({
      source: 'done-when',
      text: 'the tab shows Y,\nand Z is tested.',
    });
  });

  it('reads a "## Done when" section with its list', () => {
    const brief = '# Task\nDo it.\n\n## Done when\n- A works\n- B works\n\n## Notes\nnone';
    expect(completionCriteria(brief).text).toBe('- A works\n- B works');
  });

  it('keeps a list under a "Done when:" label', () => {
    const brief = 'Done when:\n\n- A works\n- B: still works\n\nOut of scope: C';
    expect(completionCriteria(brief).text).toBe('- A works\n- B: still works');
  });

  it('falls back to the goal, then the whole brief', () => {
    expect(completionCriteria('Goal: make it fast.\n\nWhy: slow.')).toEqual({
      source: 'goal',
      text: 'make it fast.',
    });
    expect(completionCriteria('Fix the login bug.')).toEqual({ source: 'goal', text: 'Fix the login bug.' });
  });
});

describe('parseCompletionVerdict', () => {
  it('reads the JSON verdict out of prose or a fence', () => {
    expect(parseCompletionVerdict('Looks good.\n```json\n{"met": true, "misses": []}\n```')).toEqual({
      met: true,
      misses: [],
    });
    expect(
      parseCompletionVerdict('{"met": false, "misses": ["No test covers the {retry} limit."]}'),
    ).toEqual({ met: false, misses: ['No test covers the {retry} limit.'] });
  });

  it('rejects a reply with no verdict, or "not met" with no specific miss', () => {
    expect(parseCompletionVerdict('I could not decide.')).toBeNull();
    expect(parseCompletionVerdict('{"met": false, "misses": []}')).toBeNull();
  });
});

describe('nextCompletionCheck', () => {
  const start: CompletionCheck = {
    prUrl: PR,
    workerThreadId: 'worker',
    status: 'checking',
    misses: [],
    attempts: 0,
    sendBacks: 0,
    sendBackLimit: COMPLETION_SEND_BACK_LIMIT,
    at: 't0',
  };

  it('sends a miss back until the limit, then stops at limit', () => {
    const miss = { met: false, misses: ['A is missing.'] };
    const one = nextCompletionCheck(start, miss, 't1');
    expect(one.record).toMatchObject({ status: 'sent_back', sendBacks: 1, attempts: 1, sentAt: 't1' });
    expect(one.sendBack).toEqual(['A is missing.']);
    const two = nextCompletionCheck(one.record, miss, 't2');
    expect(two.record).toMatchObject({ status: 'sent_back', sendBacks: 2, attempts: 2 });
    const three = nextCompletionCheck(two.record, miss, 't3');
    expect(three.record).toMatchObject({ status: 'limit', sendBacks: 2, attempts: 3, misses: ['A is missing.'] });
    expect(three.sendBack).toBeNull();
  });

  it('met clears the misses', () => {
    const next = nextCompletionCheck({ ...start, misses: ['old'], sendBacks: 1 }, { met: true, misses: [] }, 't1');
    expect(next.record).toMatchObject({ status: 'met', misses: [], sendBacks: 1 });
    expect(next.sendBack).toBeNull();
  });
});

describe('shouldStartCompletionCheck / shouldRecheckAfterTurn', () => {
  const rec = (over: Partial<CompletionCheck>): CompletionCheck => ({
    prUrl: PR,
    workerThreadId: 'worker',
    status: 'met',
    misses: [],
    attempts: 1,
    sendBacks: 0,
    sendBackLimit: 2,
    at: '2026-12-21T00:00:00.000Z',
    ...over,
  });

  it('checks a new PR once', () => {
    const now = Date.parse('2026-12-21T00:01:00.000Z');
    expect(shouldStartCompletionCheck(null, PR, now)).toBe(true);
    expect(shouldStartCompletionCheck(rec({}), `${PR}/`, now)).toBe(false);
    expect(shouldStartCompletionCheck(rec({}), 'https://github.com/o/r/pull/8', now)).toBe(true);
    expect(shouldStartCompletionCheck(rec({ status: 'checking' }), PR, now)).toBe(false);
    expect(shouldStartCompletionCheck(rec({ status: 'checking' }), PR, now + 60 * 60_000)).toBe(true);
  });

  it('re-checks only after a turn that started after the send-back', () => {
    const sent = rec({ status: 'sent_back', sendBacks: 1, sentAt: '2026-12-21T00:05:00.000Z' });
    const before = { role: 'user' as const, text: 'earlier', ts: '2026-12-21T00:04:00.000Z' };
    const after = { role: 'user' as const, text: `${SEND_BACK_LEAD} …`, ts: '2026-12-21T00:05:01.000Z' };
    expect(shouldRecheckAfterTurn({ id: 'worker', queue: [], messages: [before], completionCheck: sent })).toBe(false);
    expect(
      shouldRecheckAfterTurn({ id: 'worker', queue: [`${SEND_BACK_LEAD} x`], messages: [before], completionCheck: sent }),
    ).toBe(false);
    expect(shouldRecheckAfterTurn({ id: 'worker', queue: [], messages: [before, after], completionCheck: sent })).toBe(true);
    expect(shouldRecheckAfterTurn({ id: 'other', queue: [], messages: [after], completionCheck: sent })).toBe(false);
  });
});

describe('completion check flow', () => {
  let wt: string;
  let replies: string[];
  let sent: { id: string; prompt: string }[];
  let clock: number;
  let deps: CompletionCheckDeps;
  let run: ReturnType<typeof vi.fn>;

  const turn = (text: string) => {
    const w = store.get('worker')!;
    clock += 1000;
    store.set('worker', {
      ...w,
      messages: [...w.messages, { role: 'user', text, ts: new Date(clock).toISOString() }],
    });
  };

  beforeEach(() => {
    store.clear();
    wt = mkdtempSync(join(tmpdir(), 'sideboard-completion-'));
    replies = [];
    sent = [];
    clock = Date.parse('2026-12-21T00:00:00.000Z');
    run = vi.fn(async () => replies.shift() ?? '');
    deps = {
      send: async (id, prompt) => {
        sent.push({ id, prompt });
        turn(prompt);
      },
      run,
      diff: async () => 'diff --git a/x b/x\n+added',
      now: () => new Date((clock += 1000)),
    };
    store.set('worker', chat({ worktreePath: wt }));
    store.set('review', chat({ id: 'review', title: 'Review', parentThreadId: null, worktreePath: wt }));
  });

  afterEach(() => rmSync(wt, { recursive: true, force: true }));

  const writeBrief = (text: string) => {
    mkdirSync(join(wt, '.context'), { recursive: true });
    writeFileSync(join(wt, '.context', 'brief.md'), text);
  };

  it('does nothing in a workspace with no brief', async () => {
    expect(await runCompletionCheckOnPr(store.get('worker')!, PR, deps)).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(store.get('worker')!.completionCheck).toBeUndefined();
  });

  it('met: records the verdict on every chat and sends nothing', async () => {
    writeBrief('Done when: the Proof tab shows the verdict.');
    replies.push('{"met": true, "misses": []}');
    const record = await runCompletionCheckOnPr(store.get('review')!, PR, deps);
    expect(record).toMatchObject({ status: 'met', attempts: 1, checker: 'Codex', criteria: 'done-when' });
    expect(sent).toEqual([]);
    expect(store.get('review')!.completionCheck?.status).toBe('met');
    expect(run.mock.calls[0]![0].prompt).toContain('DONE WHEN:\nthe Proof tab shows the verdict.');
    // Same PR again (a later meta sync): no second check.
    expect(await runCompletionCheckOnPr(store.get('worker')!, PR, deps)).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('not met → send-back; the fix re-checks met', async () => {
    writeBrief('Done when: a test covers the retry limit.');
    replies.push('{"met": false, "misses": ["No test covers the retry limit."]}');
    const first = await runCompletionCheckOnPr(store.get('worker')!, PR, deps);
    expect(first).toMatchObject({ status: 'sent_back', sendBacks: 1 });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.id).toBe('worker');
    expect(sent[0]!.prompt).toContain('- No test covers the retry limit.');
    expect(sent[0]!.prompt).toContain('send-back 1 of 2');

    replies.push('{"met": true, "misses": []}');
    const second = await runCompletionRecheck('worker', deps);
    expect(second).toMatchObject({ status: 'met', attempts: 2, sendBacks: 1, misses: [] });
    // A later turn does not check again.
    turn('unrelated');
    expect(await runCompletionRecheck('worker', deps)).toBeNull();
  });

  it('a third miss stops at the limit and is left for the person', async () => {
    writeBrief('Done when: A works.');
    const miss = '{"met": false, "misses": ["A does not work."]}';
    replies.push(miss, miss, miss);
    await runCompletionCheckOnPr(store.get('worker')!, PR, deps);
    await runCompletionRecheck('worker', deps);
    const third = await runCompletionRecheck('worker', deps);
    expect(third).toMatchObject({ status: 'limit', attempts: 3, sendBacks: 2, misses: ['A does not work.'] });
    expect(sent).toHaveLength(2);
    expect(await runCompletionRecheck('worker', deps)).toBeNull();
  });

  it('records an error when the check cannot run, and sends nothing', async () => {
    writeBrief('Done when: A works.');
    run.mockRejectedValueOnce(new Error('codex: not signed in'));
    const record = await runCompletionCheckOnPr(store.get('worker')!, PR, deps);
    expect(record).toMatchObject({ status: 'error', error: 'codex: not signed in', attempts: 0 });
    expect(sent).toEqual([]);
  });

  it('records an error when the reply is not a verdict', async () => {
    writeBrief('Done when: A works.');
    replies.push('Not sure.');
    const record = await runCompletionCheckOnPr(store.get('worker')!, PR, deps);
    expect(record?.status).toBe('error');
    expect(sent).toEqual([]);
  });
});

describe('chooseChecker', () => {
  it("uses Review's pick when it can run one-shot, else the author's agent", async () => {
    const worker = chat({});
    expect(await chooseChecker(worker, [worker])).toMatchObject({ agent: 'codex' });
    vi.mocked(chooseReviewAgent).mockResolvedValueOnce({ agent: 'cursor', note: '' });
    expect(await chooseChecker(worker, [worker])).toEqual({ agent: 'claude' });
    vi.mocked(chooseReviewAgent).mockResolvedValueOnce(null);
    expect(await chooseChecker(worker, [worker])).toEqual({ agent: 'claude' });
  });
});
