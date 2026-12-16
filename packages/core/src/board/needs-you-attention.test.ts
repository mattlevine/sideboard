import { describe, expect, it } from 'vitest';
import type { Thread } from '../types/thread.js';
import { isHomeBoardThread, listNeedsYouChats, reviewRequestedChatIds } from './home-board.js';

const at = '2026-12-01T00:00:00.000Z';

function chat(id: string, over: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    sourceType: 'branch',
    sourceRef: 'main',
    branchName: `thread/${id}`,
    worktreePath: `/wt/${id}`,
    repoPath: '/repo',
    agent: 'claude',
    status: 'idle',
    queue: [],
    parentThreadId: null,
    createdAt: at,
    updatedAt: at,
    messages: [],
    attachments: [],
    ...over,
  } as Thread;
}

const orch = (id: string, over: Partial<Thread> = {}) =>
  chat(id, { sourceType: 'orchestration', repoPath: '__global__', worktreePath: '/g', branchName: 'global', ...over });

describe('Needs you: from attention', () => {
  it('lists an orchestrator waiting on the person, labelled as an orchestrator', () => {
    const rows = listNeedsYouChats([
      orch('release', { agentBlock: { source: 'plan', reason: 'Plan is ready', at } }),
      chat('ws', { agentBlock: { source: 'plan', reason: 'Plan is ready', at } }),
    ]);
    expect(rows.map((r) => [r.thread.id, r.orchestrator ?? false])).toEqual([
      ['release', true],
      ['ws', false],
    ]);
    expect(rows[0]).toMatchObject({ source: 'plan', answer: { kind: 'plan' } });
  });

  it('lists every chat that failed — orchestrators, sub-orchestrators and workers — in a Failed group after Needs input', () => {
    const rows = listNeedsYouChats([
      orch('billing', { status: 'error', lastError: 'codex exited 1', updatedAt: '2026-12-02T00:00:00.000Z' }),
      orch('backfill', { status: 'broken' }),
      orch('release'),
      orch('notes', { parentThreadId: 'release', subOrchestrator: true, status: 'error', lastError: 'boom' }),
      chat('ws', { status: 'error', lastError: 'gh: authentication required' }),
      chat('asks', { agentBlock: { source: 'plan', reason: 'Plan is ready', at } }),
    ]);
    expect(rows.map((r) => [r.thread.id, r.attention])).toEqual([
      ['asks', 'needs_input'],
      ['billing', 'failed'],
      ['backfill', 'failed'],
      ['notes', 'failed'],
      ['ws', 'failed'],
    ]);
    expect(rows[1]).toMatchObject({ source: 'error', reason: 'codex exited 1', answer: null, orchestrator: true });
    expect(rows[2]!.reason).toBe('Stopped with an error');
    expect(rows[4]).toMatchObject({ source: 'error', reason: 'gh: authentication required' });
    expect(rows[4]!.orchestrator).toBeUndefined();
  });

  it('lists a workspace whose pull request CI is failing, unless its agent is working on it', () => {
    const pr = { prUrl: 'https://github.com/o/r/pull/9', prState: 'OPEN', prChecksFailed: true };
    const rows = listNeedsYouChats([chat('ci', pr), chat('fixing', { ...pr, status: 'running' })]);
    expect(rows.map((r) => [r.thread.id, r.source, r.reason])).toEqual([['ci', 'ci', 'CI failing']]);
  });

  it('leaves out working, idle, ready-for-review and done chats', () => {
    const rows = listNeedsYouChats([
      chat('run', { status: 'running' }),
      chat('idle'),
      chat('merged', { prUrl: 'https://github.com/o/r/pull/1', prState: 'MERGED' }),
      chat('archived', { status: 'archived', lastError: 'old' }),
    ]);
    expect(rows).toEqual([]);
  });

  it('skips a reported block and a healthy orchestrator', () => {
    const rows = listNeedsYouChats([
      orch('reviews', { agentBlock: { source: 'reported', reason: 'Child blocked', at } }),
      orch('idle'),
    ]);
    expect(rows).toEqual([]);
  });

  it('keeps orchestrators off the Home board columns (assembleHomeBoard filters on isHomeBoardThread)', () => {
    const blocked = orch('release', { agentBlock: { source: 'ask_user', reason: 'Which tag?', at } });
    expect(listNeedsYouChats([blocked])).toHaveLength(1);
    expect(isHomeBoardThread(blocked)).toBe(false);
    expect(isHomeBoardThread(chat('ws'))).toBe(true);
  });

  it('maps the review snapshot to the chats it names, so they read as ready for review', () => {
    const review = chat('review', { sourceType: 'pr', sourceRef: '212', prUrl: 'https://github.com/o/r/pull/212', prState: 'OPEN' });
    const ids = reviewRequestedChatIds(
      [
        { repoPath: '/repo', repoName: 'r', number: 212, title: 'billing', url: 'https://github.com/o/r/pull/212' },
        { repoPath: '/repo', repoName: 'r', number: 999, title: 'no chat', url: 'https://github.com/o/r/pull/999' },
      ],
      [review, chat('other')],
    );
    expect([...ids]).toEqual(['review']);
  });
});
