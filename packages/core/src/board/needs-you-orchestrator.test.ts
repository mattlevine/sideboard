import { describe, expect, it } from 'vitest';
import type { Thread } from '../types/thread.js';
import { isHomeBoardThread, listNeedsYouChats } from './home-board.js';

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

describe('Needs you: orchestrators', () => {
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

  it('lists an orchestrator that errored, and not a workspace that errored', () => {
    const rows = listNeedsYouChats([
      orch('billing', { status: 'error', lastError: 'codex exited 1', updatedAt: '2026-12-02T00:00:00.000Z' }),
      orch('backfill', { status: 'broken' }),
      chat('ws', { status: 'error', lastError: 'tests failed' }),
    ]);
    expect(rows.map((r) => r.thread.id)).toEqual(['billing', 'backfill']);
    expect(rows[0]).toMatchObject({ source: 'error', reason: 'codex exited 1', answer: null, orchestrator: true });
    expect(rows[1]!.reason).toBe('The orchestrator stopped with an error.');
  });

  it('skips a sub-orchestrator that errored (its parent was woken) unless the parent is gone', () => {
    const rows = listNeedsYouChats([
      orch('release'),
      orch('notes', { parentThreadId: 'release', subOrchestrator: true, status: 'error', lastError: 'boom' }),
      orch('orphan', { parentThreadId: 'archived-boss', subOrchestrator: true, status: 'error', lastError: 'boom' }),
    ]);
    expect(rows.map((r) => r.thread.id)).toEqual(['orphan']);
  });

  it('lists an errored fork of an orchestrator (it reports to no one)', () => {
    const rows = listNeedsYouChats([orch('release'), orch('fork', { parentThreadId: 'release', status: 'error' })]);
    expect(rows.map((r) => r.thread.id)).toEqual(['fork']);
  });

  it('finds a continued sub-orchestrator parent among archived chats', () => {
    const sub = orch('notes', { parentThreadId: 'release', subOrchestrator: true, status: 'archived', quotaContinuationIds: ['notes2'] });
    const next = orch('notes2', { parentThreadId: 'notes', status: 'error', lastError: 'boom' });
    const live = [orch('release'), next];
    expect(listNeedsYouChats(live).map((r) => r.thread.id)).toEqual(['notes2']);
    expect(listNeedsYouChats(live, [sub])).toEqual([]);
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
});
