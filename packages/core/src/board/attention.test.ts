import { describe, expect, it } from 'vitest';
import type { Thread } from '../types/thread.js';
import { slimThreadForUiList } from '../store/thread-list.js';
import {
  ATTENTION_LABEL,
  ATTENTION_ORDER,
  attentionSummary,
  chatAttention,
  countAttention,
  hasUnseenTurn,
  isUrgentAttention,
  reportsToOrchestrator,
  rollupAttention,
} from './attention.js';

const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-01T00:01:00.000Z';
const T2 = '2026-12-01T00:02:00.000Z';
const T3 = '2026-12-01T00:03:00.000Z';

function chat(over: Partial<Thread> = {}): Thread {
  return {
    id: 'c1',
    title: 'c1',
    sourceType: 'branch',
    sourceRef: 'main',
    branchName: 'thread/c1',
    worktreePath: '/wt/c1',
    repoPath: '/repo',
    agent: 'claude',
    status: 'idle',
    queue: [],
    parentThreadId: null,
    prUrl: null,
    prTitle: null,
    prState: null,
    createdAt: T0,
    updatedAt: T1,
    messages: [],
    attachments: [],
    ...over,
  } as Thread;
}

const reply = (ts: string, text = 'Done: tests pass.') => ({ role: 'agent' as const, text, ts });
const ask = (over: Partial<NonNullable<Thread['agentBlock']>> = {}) =>
  ({ source: 'ask_user' as const, reason: 'Which PR first?', at: T2, onScreen: true, ...over });

describe('chatAttention: every state', () => {
  it('needs_input for ask_user, plan, permission and decision', () => {
    const asked = chat({
      agentBlock: ask(),
      messages: [{ role: 'agent', text: '', ts: T2, parts: [{ type: 'tool', id: 't', name: 'ask_user', status: 'done', input: { questions: [{ question: 'Which PR first?', options: [{ label: 'A' }, { label: 'B' }] }] } }] } as never],
    });
    expect(chatAttention(asked)).toMatchObject({ attention: 'needs_input', cause: 'ask_user', reason: 'Which PR first?', at: T2 });
    expect(chatAttention(chat({ agentBlock: { source: 'plan', reason: 'Plan is ready', at: T2 } }))).toMatchObject({ attention: 'needs_input', cause: 'plan' });
    expect(
      chatAttention(chat({ status: 'running', agentBlock: { source: 'permission', reason: 'Run rm?', at: T2, permission: { id: 'p', title: 'Run rm?', detail: '', allowSession: false } } })),
    ).toMatchObject({ attention: 'needs_input', cause: 'permission' });
    expect(
      chatAttention(chat({ agentBlock: { source: 'decision', reason: 'Acknowledge "Spec"', at: T2, decision: { kind: 'artifact', id: 'a', title: 'Spec' } } })),
    ).toMatchObject({ attention: 'needs_input', cause: 'decision' });
  });

  it('failed for an agent error, with the error as the one-line reason', () => {
    expect(chatAttention(chat({ status: 'error', lastError: 'gh: authentication required\n(run gh auth login)' }))).toEqual({
      attention: 'failed',
      cause: 'error',
      reason: 'gh: authentication required (run gh auth login)',
      at: T1,
    });
    expect(chatAttention(chat({ status: 'broken' }))).toMatchObject({ attention: 'failed', reason: 'Stopped with an error' });
  });

  it('failed for failing CI on an open pull request', () => {
    const pr = { prUrl: 'https://github.com/o/r/pull/1', prState: 'OPEN', prChecksFailed: true };
    expect(chatAttention(chat(pr))).toMatchObject({ attention: 'failed', cause: 'ci', reason: 'CI failing' });
  });

  it('working while running or queued', () => {
    expect(chatAttention(chat({ status: 'running' }))).toMatchObject({ attention: 'working', cause: 'running' });
    expect(chatAttention(chat({ status: 'queued' }))).toMatchObject({ attention: 'working', cause: 'queued' });
  });

  it('ready_for_review for an unseen finished turn, with the reply as the reason', () => {
    const c = chat({ messages: [{ role: 'user', text: 'go', ts: T1 }, reply(T2, 'Queue is in place.\nTests pass.')] });
    expect(chatAttention(c, { seenAt: T1 })).toEqual({
      attention: 'ready_for_review',
      cause: 'turn',
      reason: 'Queue is in place. Tests pass.',
      at: T2,
    });
  });

  it('ready_for_review when your review is requested on its open pull request', () => {
    const c = chat({ prUrl: 'https://github.com/o/r/pull/2', prState: 'OPEN' });
    expect(chatAttention(c, { reviewRequested: true })).toMatchObject({ attention: 'ready_for_review', cause: 'review_requested' });
  });

  it('idle when there is nothing new', () => {
    expect(chatAttention(chat())).toMatchObject({ attention: 'idle', cause: 'none' });
    expect(chatAttention(chat({ messages: [reply(T2)] }), { seenAt: T3 })).toMatchObject({ attention: 'idle' });
    expect(chatAttention(chat({ status: 'stopped' }))).toMatchObject({ attention: 'idle' });
  });

  it('done when archived, merged or closed', () => {
    expect(chatAttention(chat({ status: 'archived' }))).toMatchObject({ attention: 'done', cause: 'archived' });
    expect(chatAttention(chat({ prUrl: 'https://github.com/o/r/pull/3', prState: 'MERGED' }))).toMatchObject({ attention: 'done', cause: 'merged' });
    expect(chatAttention(chat({ prUrl: 'https://github.com/o/r/pull/3', prState: 'CLOSED' }))).toMatchObject({ attention: 'done', cause: 'closed' });
  });
});

describe('chatAttention: edge cases', () => {
  it('a reported wake is for the orchestrator, not the person', () => {
    expect(chatAttention(chat({ agentBlock: { source: 'reported', reason: 'Child blocked', at: T2 } }))).toMatchObject({ attention: 'idle' });
  });

  it('an ask stamped mid-turn and not on screen yet is still working', () => {
    expect(chatAttention(chat({ status: 'running', agentBlock: ask({ onScreen: false }) }))).toMatchObject({ attention: 'working' });
  });

  it('a skipped question no longer needs input', () => {
    const c = chat({ agentBlock: ask({ questionSignature: 'sig' }), dismissedQuestionSignature: 'sig' });
    expect(chatAttention(c).attention).not.toBe('needs_input');
  });

  it('an agent error outranks a stale block, and archived outranks everything', () => {
    expect(chatAttention(chat({ status: 'error', lastError: 'boom', agentBlock: ask() }))).toMatchObject({ attention: 'failed' });
    expect(chatAttention(chat({ status: 'archived', lastError: 'boom', agentBlock: ask() }))).toMatchObject({ attention: 'done' });
  });

  it('a question outranks failing CI', () => {
    const c = chat({ agentBlock: { source: 'plan', reason: 'Plan is ready', at: T2 }, prUrl: 'https://github.com/o/r/pull/1', prState: 'OPEN', prChecksFailed: true });
    expect(chatAttention(c).attention).toBe('needs_input');
  });

  it('failing CI while the agent is running is working (it is likely fixing it)', () => {
    const c = chat({ status: 'running', prUrl: 'https://github.com/o/r/pull/1', prState: 'OPEN', prChecksFailed: true });
    expect(chatAttention(c).attention).toBe('working');
  });

  it('failing CI on a merged or closed PR is done, not failed', () => {
    expect(chatAttention(chat({ prUrl: 'https://github.com/o/r/pull/1', prState: 'MERGED', prChecksFailed: true })).attention).toBe('done');
    expect(chatAttention(chat({ prUrl: 'https://github.com/o/r/pull/1', prState: 'CLOSED', prChecksFailed: true })).attention).toBe('done');
  });

  it('an unseen turn on a merged PR is done; a review request on a merged PR is ignored', () => {
    const merged = chat({ prUrl: 'https://github.com/o/r/pull/1', prState: 'MERGED', messages: [reply(T2)] });
    expect(chatAttention(merged, { seenAt: T1, reviewRequested: true }).attention).toBe('done');
  });

  it('unseen needs a seen mark: none tracked means never unseen', () => {
    const c = chat({ messages: [reply(T2)] });
    expect(hasUnseenTurn(c, null)).toBe(false);
    expect(hasUnseenTurn(c, undefined)).toBe(false);
    expect(chatAttention(c).attention).toBe('idle');
  });

  it('a reply at exactly the seen mark is seen', () => {
    expect(hasUnseenTurn(chat({ messages: [reply(T2)] }), T2)).toBe(false);
  });

  it('a running turn is not unseen until it finishes', () => {
    const c = chat({ status: 'running', messages: [reply(T2)] });
    expect(hasUnseenTurn(c, T1)).toBe(false);
  });

  it('a chat with no agent reply is not unseen', () => {
    expect(hasUnseenTurn(chat({ messages: [{ role: 'user', text: 'hi', ts: T2 }] }), T1)).toBe(false);
  });

  it('a user message after the reply does not make it unseen', () => {
    const c = chat({ messages: [reply(T1), { role: 'user', text: 'thanks', ts: T3 }] });
    expect(hasUnseenTurn(c, T2)).toBe(false);
  });

  it('works on the slim list copy (last agent stub keeps its timestamp)', () => {
    const c = chat({ listPreview: true, messages: [{ role: 'agent', text: 'Preview', ts: T2 }] });
    expect(chatAttention(c, { seenAt: T1 })).toMatchObject({ attention: 'ready_for_review', reason: 'Preview' });
  });

  it('truncates a long reason to one line', () => {
    const long = 'x'.repeat(500);
    const { reason } = chatAttention(chat({ status: 'error', lastError: long }));
    expect(reason.length).toBe(200);
    expect(reason.endsWith('…')).toBe(true);
  });
});

describe('chatAttention: review fixes', () => {
  it('a recorded crash is failed, with its note; an intentional stop stays idle', () => {
    const crash = chat({ status: 'stopped', stop: { kind: 'crash', reason: 'Process died (agent exited)', at: T2 } });
    expect(chatAttention(crash)).toEqual({ attention: 'failed', cause: 'error', reason: 'Process died (agent exited)', at: T2 });
    const stopped = chat({ status: 'stopped', lastError: 'Stopped by the Lead', stop: { kind: 'stop', reason: 'Stopped by the Lead', at: T2 } });
    expect(chatAttention(stopped).attention).toBe('idle');
  });

  it('a failure whose lastError was cleared (the reply explains it) keeps the reply as its reason', () => {
    const explained = chat({
      status: 'error',
      lastError: null,
      messages: [
        { role: 'user', text: 'go', ts: T1 },
        { role: 'agent', text: "You've hit your session limit · resets 3pm", ts: T2 },
      ],
    });
    expect(chatAttention(explained).reason).toBe("You've hit your session limit · resets 3pm");
    // A reply from an earlier turn is not this failure's explanation.
    const older = chat({ status: 'error', messages: [{ role: 'agent', text: 'Done earlier', ts: T1 }, { role: 'user', text: 'again', ts: T2 }] });
    expect(chatAttention(older).reason).toBe('Stopped with an error');
  });
});

describe('failureReason: the failure, not the partial reply', () => {
  const turn = (agent: Record<string, unknown>) =>
    chat({ status: 'error', lastError: null, messages: [{ role: 'user', text: 'build it', ts: T1 }, { role: 'agent', ts: T2, ...agent } as never] });

  it('prefers the failure appended after partial output (invalid API key) over the last text part', () => {
    const c = turn({
      text: 'I will check the build now.\n\nInvalid API key · Please run /login',
      parts: [{ type: 'text', text: 'I will check the build now.' }],
    });
    expect(chatAttention(c).reason).toBe('Invalid API key · Please run /login');
  });

  it('uses a failed tool part that ends the turn', () => {
    const c = turn({
      text: 'Running the migration.',
      parts: [
        { type: 'text', text: 'Running the migration.' },
        { type: 'tool', id: 't', name: 'Bash', status: 'error', result: 'psql: connection refused' },
      ],
    });
    expect(chatAttention(c).reason).toBe('psql: connection refused');
  });

  it('uses the stored text when the turn has no reply text, and the reply when it is itself the explanation', () => {
    expect(chatAttention(turn({ text: 'exit 1: spawn claude ENOENT', parts: [] })).reason).toBe('exit 1: spawn claude ENOENT');
    const limit = "You've hit your session limit · resets 3pm";
    expect(chatAttention(turn({ text: limit, parts: [{ type: 'text', text: limit }] })).reason).toBe(limit);
  });

  it('the list copy carries the same failure (its preview drops the appended part)', () => {
    const full = turn({
      text: 'I will check the build now.\n\nInvalid API key · Please run /login',
      parts: [{ type: 'text', text: 'I will check the build now.' }],
    });
    const slim = slimThreadForUiList(full);
    expect(slim.lastError).toBe('Invalid API key · Please run /login');
    expect(chatAttention(slim).reason).toBe('Invalid API key · Please run /login');
    // A recorded lastError, or a healthy chat, is left alone.
    expect(slimThreadForUiList({ ...full, lastError: 'boom' }).lastError).toBe('boom');
    expect(slimThreadForUiList({ ...full, status: 'idle' }).lastError).toBeNull();
  });
});

describe('attention helpers', () => {
  it('has one label per state, in urgency order', () => {
    expect(ATTENTION_ORDER).toEqual(['needs_input', 'failed', 'ready_for_review', 'working', 'idle', 'done']);
    expect(Object.keys(ATTENTION_LABEL).sort()).toEqual([...ATTENTION_ORDER].sort());
    expect(new Set(Object.values(ATTENTION_LABEL)).size).toBe(ATTENTION_ORDER.length);
  });

  it('rolls a group up to its most urgent state', () => {
    expect(rollupAttention(['idle', 'working', 'failed'])).toBe('failed');
    expect(rollupAttention(['done', 'ready_for_review'])).toBe('ready_for_review');
    expect(rollupAttention([])).toBe('idle');
  });

  it('only needs input and failed are urgent', () => {
    expect(ATTENTION_ORDER.filter(isUrgentAttention)).toEqual(['needs_input', 'failed']);
  });

  it('summarizes counts in the shared words, urgent first, zeros dropped', () => {
    const counts = countAttention(['needs_input', 'needs_input', 'failed', 'working', 'idle', 'ready_for_review']);
    expect(counts).toMatchObject({ needs_input: 2, failed: 1, working: 1, idle: 1, ready_for_review: 1, done: 0 });
    expect(attentionSummary(counts)).toBe('2 need input · 1 failed · 1 working');
    expect(attentionSummary(countAttention(['needs_input']))).toBe('1 needs input');
    expect(attentionSummary(countAttention(['idle']))).toBe('');
  });

  it('knows when a chat reports to an orchestrator', () => {
    const orch = chat({ id: 'o', sourceType: 'orchestration', repoPath: '__global__' });
    const worker = chat({ id: 'w', parentThreadId: 'o' });
    const find = (id: string) => [orch, worker].find((t) => t.id === id);
    expect(reportsToOrchestrator(worker, find)).toBe(true);
    expect(reportsToOrchestrator(orch, find)).toBe(false);
    expect(reportsToOrchestrator(chat({ id: 'solo' }), find)).toBe(false);
  });
});
