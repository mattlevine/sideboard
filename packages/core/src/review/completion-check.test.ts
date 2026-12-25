import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CompletionCheck } from '../types/completion-check.js';
import type { CompletionCheckRunner } from './completion-check-runner.js';
import type { Thread } from '../types/thread.js';
import { unmetDoneWhen } from '../board/attention.js';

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
  UNREADABLE_DONE_WHEN,
  criteriaItems,
  nextCompletionCheck,
  parseCompletionVerdict,
  runCompletionCheckOnPr,
  runCompletionRecheck,
  correctionState,
  needsPrDiscovery,
  readCheckoutCheck,
  completionCheckAfterTurn,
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
  it.each([
    'Done when (all visible in the diff):',
    'Done-when [v2]:',
    '**Done when** (all visible in the diff):',
    '**Done when (all visible in the diff):**',
    'Done when all of these hold:',
    'Done when — visible in the diff:',
    '## Done when (all visible in the diff)',
    '## Acceptance criteria - tests',
  ])('reads %s as the Done-when', (label) => {
    const brief = `Goal: ship X and Y.\n\n${label}\n- A works\n- B works\nOut of scope (for now):\n- Y`;
    expect(completionCriteria(brief)).toEqual({ source: 'done-when', text: '- A works\n- B works' });
  });

  it.each([
    '## Done when\n- A works\n- B works\n\nOut of scope:\nRetries.',
    '## Done when\n- A works\n- B works\nOut of scope:\nRetries.',
    '## Done when\n\n- A works\n- B works\n\nRetries are not part of this.',
    'Done when:\n- A works\n- B works\n\nRetries are not part of this.',
  ])('ends a Done-when before what follows it: %j', (brief) => {
    expect(completionCriteria(brief)!.text).toBe('- A works\n- B works');
  });

  it('keeps what is nested under a bullet, and prose under a heading', () => {
    expect(completionCriteria('Done when:\n- A works\n\n  Note: on the phone too.\n- B works')!.text).toBe(
      '- A works\n  Note: on the phone too.\n- B works',
    );
    expect(completionCriteria('## Done when\nA works.\n\nB works.\n\n## Notes\nnone')!.text).toBe('A works.\nB works.');
  });

  it.each([
    '## Done when\nDesktop:\n- A works\nPhone:\n- B works',
    '## Done when\nDesktop:\n- A works\n\nPhone:\n- B works',
    '## Done when\n- A works\n\nPhone:\n- B works',
    '## Done when\n- A works\n### Phone\n- B works',
    'Done when:\n- A works\nPhone:\n- B works',
    'Done when:\n- A works\n### Phone\n- B works',
    'Done when:\n- A works\n\n**Phone app**:\n- B works',
    '## Done when\nDesktop: A works.\nPhone: B works.',
    'Done when: Desktop: A works.\nPhone: B works.',
    '## Goal\nDesktop:\n- A works\nPhone:\n- B works',
  ])('never grades part of criteria grouped under labels: %j', (brief) => {
    const criteria = completionCriteria(brief);
    // Whole, or not at all.
    if (criteria) expect(criteria.text).toContain('B works');
    else expect(criteria).toBeNull();
  });

  it.each([
    'Done when:\n- A works\n- B works\n\nOut of scope:\n- Retries',
    'Done when:\n- A works\n- B works\n\nTest:\n- Run the app',
    '## Done when\n- A works\n- B works\n\nNot in scope:\n- Retries\n\nSteps:\n- One',
    '## Done when\n- A works\n- B works\n\n## Behavior\n- A row',
    'Done when:\n- A works\n- B works\n\nOpen a draft PR.',
    'Done when:\n- A works\n- B works\n\n## Behavior\n- A row',
  ])('still reads a list followed by something else: %j', (brief) => {
    expect(completionCriteria(brief)).toEqual({ source: 'done-when', text: '- A works\n- B works' });
  });

  it('keeps a prose Goal that other lists follow', () => {
    expect(completionCriteria('Goal: ship X.\n\nBehavior:\n- Y')).toEqual({ source: 'goal', text: 'ship X.' });
  });

  it.each([
    'Done when:\n  - A works\n  - B works',
    'Done when:\n\n  - A works\n  - B works\n\nOut of scope: C',
    '## Done when\n  - A works\n  - B works',
    '  - A works\n  - B works',
  ])('keeps equally indented criteria as two items: %j', (brief) => {
    const { items } = criteriaItems(completionCriteria(brief)!.text);
    expect(items).toEqual(['A works', 'B works']);
    const reply = '{"met": false, "misses": [{"item": 2, "miss": "B fails."}]}';
    expect(parseCompletionVerdict(reply, items)).toEqual({ met: false, misses: ['B fails.'] });
  });

  it('keeps the text on the line of a label with a note', () => {
    expect(completionCriteria('Done when (diff only): A works.')).toEqual({ source: 'done-when', text: 'A works.' });
  });

  it.each([
    'Goal: ship X.\n\nDone when the tab shows Y.',
    'Goal: ship X.\n\n**Done when** - the tab shows Y: and Z.',
    'Goal: ship X. Done when: the tab shows Y.',
    'Goal: ship X.\n\nDone when:\n\nRows:\n- A works',
    'Goal: ship X.\n\n## Done when\n',
  ])('has no criteria, not the Goal, for a Done-when it cannot read: %j', (brief) => {
    expect(completionCriteria(brief)).toBeNull();
  });

  it('does not take a mention inside a sentence for a Done-when', () => {
    expect(completionCriteria('Goal: a "Done-when" row says what it asks.')?.source).toBe('goal');
  });

  it('reads a "Done when:" paragraph and stops at the next label', () => {
    const brief = 'Goal: ship X.\n\nDone when: the tab shows Y,\nand Z is tested.\n\nTest: run it.';
    expect(completionCriteria(brief)).toEqual({
      source: 'done-when',
      text: 'the tab shows Y,\nand Z is tested.',
    });
  });

  it('reads a "## Done when" section with its list', () => {
    const brief = '# Task\nDo it.\n\n## Done when\n- A works\n- B works\n\n## Notes\nnone';
    expect(completionCriteria(brief)!.text).toBe('- A works\n- B works');
  });

  it('keeps a list under a "Done when:" label', () => {
    const brief = 'Done when:\n\n- A works\n- B: still works\n\nOut of scope: C';
    expect(completionCriteria(brief)!.text).toBe('- A works\n- B: still works');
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
    expect(parseCompletionVerdict('{"met": false, "misses": ["Add retries."]}', ['A works.'])).toBeNull();
    const first = '{"unchecked": [{"item": 1, "why": "needs a run"}], "met": true, "misses": []}';
    expect(parseCompletionVerdict(first, ['A works.'])).toEqual({ met: true, misses: [], unchecked: ['A works. (needs a run)'] });
  });
});

describe('judging only the Done-when items', () => {
  const items = ['A works.', 'The PR body names the backing PRs.'];

  it('splits the criteria into top-level list items', () => {
    expect(criteriaItems('All of:\n- A works,\n  on the phone too.\n- B is tested.')).toEqual({
      intro: 'All of:',
      items: ['A works,\n  on the phone too.', 'B is tested.'],
    });
    expect(criteriaItems('the tab shows Y,\nand Z is tested.')).toEqual({ intro: '', items: ['the tab shows Y,\nand Z is tested.'] });
  });

  it('drops a miss that names no item: a requirement the Done-when does not have', () => {
    const reply = JSON.stringify({ met: false, misses: [{ item: 1, miss: 'A fails.' }, { item: 3, miss: 'Retry it.' }, { miss: 'Add a cap.' }] });
    expect(parseCompletionVerdict(reply, items)).toEqual({ met: false, misses: ['A fails.'] });
    // With nothing left there is no verdict to act on (an error on Proof, never a send-back).
    expect(parseCompletionVerdict('{"met": false, "misses": [{"item": 9, "miss": "Retry it."}]}', items)).toBeNull();
  });

  it('reads an item it could not check as not checked, never as a miss', () => {
    const unchecked = [{ item: 2, why: 'the PR body is not an input' }];
    const named = ['The PR body names the backing PRs. (the PR body is not an input)'];
    expect(parseCompletionVerdict(JSON.stringify({ met: false, misses: [], unchecked }), items)).toEqual({
      met: true,
      misses: [],
      unchecked: named,
    });
    expect(parseCompletionVerdict(JSON.stringify({ met: false, misses: [{ item: 1, miss: 'A fails.' }], unchecked }), items)).toEqual({
      met: false,
      misses: ['A fails.'],
      unchecked: named,
    });
  });

  it('a new verdict is unanswered and keeps no earlier not-checked list', () => {
    const answered = { ...({} as CompletionCheck), attempts: 3, sendBacks: 2, answeredAt: 't0', answer: 'sent_back' as const, unchecked: ['old'] };
    const next = nextCompletionCheck(answered, { met: false, misses: ['A is missing.'] }, 't1').record;
    expect(next).toMatchObject({ status: 'limit' });
    expect([next.answeredAt, next.answer, next.unchecked]).toEqual([undefined, undefined, undefined]);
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

describe('shouldStartCompletionCheck / correctionState', () => {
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

  it('tracks the correction turn itself, not any later message', () => {
    const lead = `${SEND_BACK_LEAD} this PR does not yet meet the Done-when (send-back 1 of 2).`;
    const sent = rec({ status: 'sent_back', sendBacks: 1, sentAt: '2026-12-21T00:05:00.000Z', sentLead: lead });
    const other = { role: 'user' as const, text: 'Also rename the button.', ts: '2026-12-21T00:06:00.000Z' };
    const fix = { role: 'user' as const, text: `${lead}\n- A is missing.`, ts: '2026-12-21T00:05:01.000Z' };
    const t = (queue: string[], messages: (typeof other)[]) => ({ id: 'worker', queue, messages });
    expect(correctionState(t([`${lead}\n- A`], []), sent)).toBe('pending');
    expect(correctionState(t([], [fix]), sent)).toBe('answered');
    // Removed from the queue: a later unrelated message is not the correction.
    expect(correctionState(t([], [other]), sent)).toBe('removed');
    expect(correctionState({ id: 'other', queue: [], messages: [fix] }, sent)).toBe('none');
    expect(correctionState(t([], [fix]), rec({ status: 'met' }))).toBe('none');
  });
});

describe('completion check flow', () => {
  let wt: string;
  let replies: string[];
  let sent: { id: string; prompt: string }[];
  let clock: number;
  let deps: CompletionCheckDeps;
  let run: ReturnType<typeof vi.fn<CompletionCheckRunner>>;
  let pr: { url: string; state: string; baseRefName: string; headSha: string | null } | null;

  /** The queued correction runs: its user turn lands on the worker. */
  const turn = (text: string, id = 'worker') => {
    const w = store.get(id)!;
    clock += 1000;
    store.set(id, { ...w, messages: [...w.messages, { role: 'user', text, ts: new Date(clock).toISOString() }] });
  };

  beforeEach(() => {
    store.clear();
    wt = mkdtempSync(join(tmpdir(), 'sideboard-completion-'));
    replies = [];
    sent = [];
    clock = Date.parse('2026-12-21T00:00:00.000Z');
    pr = { url: PR, state: 'OPEN', baseRefName: 'main', headSha: 'abc' };
    run = vi.fn<CompletionCheckRunner>(async () => replies.shift() ?? '');
    deps = {
      send: async (id, prompt) => {
        sent.push({ id, prompt });
        turn(prompt, id);
      },
      run,
      diff: async () => 'diff --git a/x b/x\n+added',
      livePr: async () => pr,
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
  const miss = '{"met": false, "misses": [{"item": 1, "miss": "A does not work."}]}';

  it('does nothing in a workspace with no brief', async () => {
    expect(await runCompletionCheckOnPr(store.get('worker')!, PR, deps)).toBeNull();
    expect(run).not.toHaveBeenCalled();
    expect(store.get('worker')!.completionCheck).toBeUndefined();
  });

  it('a miss naming no item raises nothing, on the first check or a re-check', async () => {
    writeBrief('Done when: A works.');
    replies.push(miss, '{"met": false, "misses": ["Add retries."]}');
    await runCompletionCheckOnPr(store.get('worker')!, PR, deps);
    const again = await runCompletionRecheck('worker', deps);
    expect(again).toMatchObject({ status: 'error', sendBacks: 1 });
    expect(sent).toHaveLength(1);
    expect(sent.some((s) => s.prompt.includes('Add retries.'))).toBe(false);
  });

  it('an item listed both as a miss and as unchecked is unchecked: never a send-back or a limit', async () => {
    writeBrief('Done when:\n- A works.\n- The PR body names the backing PRs.');
    const both = JSON.stringify({
      met: false,
      misses: [{ item: 2, miss: 'The PR body does not name them.' }],
      unchecked: [{ item: 2, why: 'the PR body is not in the diff' }],
    });
    replies.push(both);
    const record = await runCompletionCheckOnPr(store.get('worker')!, PR, deps);
    expect(record).toMatchObject({ status: 'met', misses: [], sendBacks: 0 });
    expect(record!.unchecked).toHaveLength(1);
    expect(sent).toEqual([]);
    const items = ['A works.', 'B works.'];
    const mixed = '{"met": false, "misses": [{"item": 1, "miss": "A fails."}, {"item": 2, "miss": "B?"}], "unchecked": [{"item": 2, "why": "CI"}]}';
    expect(parseCompletionVerdict(mixed, items)!.misses).toEqual(['A fails.']);
  });

  it('does not grade the Goal when the Done-when cannot be read: no call, no send-back, no limit', async () => {
    writeBrief('Goal: add an export button.\n\nDone when the tab shows Y. No export.');
    const record = await runCompletionCheckOnPr(store.get('worker')!, PR, deps);
    expect(record).toMatchObject({ status: 'error', error: UNREADABLE_DONE_WHEN, misses: [], sendBacks: 0 });
    expect(run).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it('met: records the verdict on the checkout and every chat, and sends nothing', async () => {
    writeBrief('Done when: the Proof tab shows the verdict.');
    replies.push('{"met": true, "misses": []}');
    const record = await runCompletionCheckOnPr(store.get('review')!, PR, deps);
    expect(record).toMatchObject({ status: 'met', attempts: 1, checker: 'Codex', criteria: 'done-when' });
    expect(sent).toEqual([]);
    expect(store.get('review')!.completionCheck?.status).toBe('met');
    expect(readCheckoutCheck(wt, PR)?.status).toBe('met');
    expect(run.mock.calls[0]![0].prompt).toContain('DONE WHEN:\nthe Proof tab shows the verdict.');
    expect(await runCompletionCheckOnPr(store.get('worker')!, PR, deps)).toBeNull();
    expect(run).toHaveBeenCalledTimes(1);
  });

  it('not met → send-back; the correction turn re-checks met', async () => {
    writeBrief('Done when: a test covers the retry limit.');
    replies.push('{"met": false, "misses": [{"item": 1, "miss": "No test covers the retry limit."}]}');
    const first = await runCompletionCheckOnPr(store.get('worker')!, PR, deps);
    expect(first).toMatchObject({ status: 'sent_back', sendBacks: 1 });
    expect(first!.sentLead).toBe(sent[0]!.prompt.split('\n')[0]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.id).toBe('worker');
    expect(sent[0]!.prompt).toContain('- No test covers the retry limit.');
    expect(sent[0]!.prompt).toContain('send-back 1 of 2');

    replies.push('{"met": true, "misses": []}');
    const second = await runCompletionRecheck('worker', deps);
    expect(second).toMatchObject({ status: 'met', attempts: 2, sendBacks: 1, misses: [] });
    turn('unrelated');
    expect(await runCompletionRecheck('worker', deps)).toBeNull();
  });

  it('a third miss stops at the limit and is left for the person', async () => {
    writeBrief('Done when: A works.');
    replies.push(miss, miss, miss);
    await runCompletionCheckOnPr(store.get('worker')!, PR, deps);
    await runCompletionRecheck('worker', deps);
    const third = await runCompletionRecheck('worker', deps);
    expect(third).toMatchObject({ status: 'limit', attempts: 3, sendBacks: 2, misses: ['A does not work.'] });
    expect(sent).toHaveLength(2);
    expect(await runCompletionRecheck('worker', deps)).toBeNull();
  });

  it('an item the checker cannot verify does not reach limit', async () => {
    writeBrief('Done when:\n- A works.\n- The PR body names the backing PRs.');
    const unchecked = '"unchecked": [{"item": 2, "why": "the PR body is not an input"}]';
    const notMet = `{"met": false, "misses": [{"item": 1, "miss": "A does not work."}], ${unchecked}}`;
    replies.push(notMet, notMet, `{"met": false, "misses": [], ${unchecked}}`);
    await runCompletionCheckOnPr(store.get('worker')!, PR, deps);
    expect(run.mock.calls[0]![0].prompt).toContain('1. A works.\n2. The PR body names the backing PRs.');
    expect(sent[0]!.prompt).not.toContain('PR body'); // only the miss goes back
    await runCompletionRecheck('worker', deps);
    // Both send-backs are used: one more miss would be `limit`. What is left cannot be checked.
    const third = await runCompletionRecheck('worker', deps);
    expect(third).toMatchObject({ status: 'met', attempts: 3, sendBacks: 2, misses: [] });
    expect(third!.unchecked).toEqual(['The PR body names the backing PRs. (the PR body is not an input)']);
    expect(sent).toHaveLength(2);
    expect(unmetDoneWhen(store.get('worker')!)).toBeNull();
  });

  it('the limit holds when the worker is archived and a new tab opens', async () => {
    writeBrief('Done when: A works.');
    replies.push(miss, miss, miss, miss);
    await runCompletionCheckOnPr(store.get('worker')!, PR, deps);
    await runCompletionRecheck('worker', deps);
    await runCompletionRecheck('worker', deps);
    store.set('worker', { ...store.get('worker')!, status: 'archived' });
    store.set('tab', chat({ id: 'tab', worktreePath: wt, completionCheck: null }));
    expect(await runCompletionCheckOnPr(store.get('tab')!, PR, deps)).toBeNull();
    expect(sent).toHaveLength(2);
    expect(run).toHaveBeenCalledTimes(3);
  });

  it('a removed correction is not re-checked, even after another message', async () => {
    writeBrief('Done when: A works.');
    replies.push(miss, '{"met": true, "misses": []}');
    deps.send = async (id, prompt) => {
      sent.push({ id, prompt });
      store.set(id, { ...store.get(id)!, queue: [prompt] });
    };
    await runCompletionCheckOnPr(store.get('worker')!, PR, deps);
    // A turn that was already running ends while the correction is queued.
    expect(await runCompletionRecheck('worker', deps)).toBeNull();
    // The person removes the correction from the queue and sends something else.
    store.set('worker', { ...store.get('worker')!, queue: [] });
    turn('Rename the button instead.');
    const record = await runCompletionRecheck('worker', deps);
    expect(record).toMatchObject({ status: 'error', sendBacks: 1 });
    expect(record!.error).toMatch(/removed/);
    expect(run).toHaveBeenCalledTimes(1);
    expect(await runCompletionRecheck('worker', deps)).toBeNull();
  });

  it('a late verdict on a merged or different PR is not used', async () => {
    writeBrief('Done when: A works.');
    replies.push(miss);
    pr = { url: PR, state: 'MERGED', baseRefName: 'main', headSha: 'abc' };
    const merged = await runCompletionCheckOnPr(store.get('worker')!, PR, deps);
    expect(merged).toMatchObject({ status: 'error', sendBacks: 0 });
    expect(merged!.error).toMatch(/merged/);
    expect(sent).toEqual([]);
  });

  it('does not send when the worker was archived mid-check', async () => {
    writeBrief('Done when: A works.');
    deps.run = async () => {
      store.set('worker', { ...store.get('worker')!, status: 'archived' });
      return miss;
    };
    const record = await runCompletionCheckOnPr(store.get('worker')!, PR, deps);
    expect(record?.status).toBe('error');
    expect(record?.error).toMatch(/archived/);
    expect(sent).toEqual([]);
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

  it('a worker with a brief and no PR looks the PR up after its turn', async () => {
    const discover = vi.fn(async () => null);
    store.set('worker', chat({ worktreePath: wt, prUrl: null }));
    expect(needsPrDiscovery(store.get('worker')!)).toBe(false);
    writeBrief('Done when: A works.');
    expect(needsPrDiscovery(store.get('worker')!)).toBe(true);
    expect(needsPrDiscovery(store.get('review')!)).toBe(false);
    completionCheckAfterTurn('worker', deps.send, discover);
    await vi.waitFor(() => expect(discover).toHaveBeenCalledTimes(1));
    store.set('worker', chat({ worktreePath: wt }));
    expect(needsPrDiscovery(store.get('worker')!)).toBe(false);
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
