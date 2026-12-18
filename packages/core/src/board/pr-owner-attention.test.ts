import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { liveAttentionStates } from '../remote/phone-push-watch.js';
import { createEmptyThread, updateThread, writeThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { chatAttention, prNonOwnerIds, prOwnerOf } from './attention.js';
import { attentionNotes } from './attention-notes.js';
import { listNeedsYouChats } from './home-board.js';

const PR = 'https://github.com/acme/app/pull/7';
const OTHER = 'https://github.com/acme/app/pull/9';

function chat(id: string, createdAt: string, over: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    sourceType: 'branch',
    sourceRef: 'main',
    branchName: 'feature',
    worktreePath: '/wt/one',
    repoPath: '/repo',
    agent: 'claude',
    status: 'idle',
    queue: [],
    parentThreadId: null,
    createdAt,
    updatedAt: createdAt,
    messages: [],
    attachments: [],
    prUrl: PR,
    prState: 'OPEN',
    ...over,
  } as Thread;
}

/** A worker, the Review tab opened on it, and a fork of the worker: one checkout, one PR. */
function workspace(prChecksFailed: boolean, over: { path?: string; prUrl?: string; prefix?: string } = {}): Thread[] {
  const base = { worktreePath: over.path ?? '/wt/one', prUrl: over.prUrl ?? PR, prChecksFailed };
  const p = over.prefix ?? '';
  return [
    chat(`${p}review`, '2026-12-01T00:00:00.000Z', { ...base, title: 'Review' }),
    chat(`${p}worker`, '2026-12-01T00:00:01.000Z', base),
    chat(`${p}fork`, '2026-12-01T00:00:02.000Z', { ...base, title: 'Arsenal' }),
  ];
}

describe('PR owner', () => {
  it('is the oldest live chat that is not a review chat', () => {
    // The Review tab is listed first and is older here; it is still not the owner.
    const ws = workspace(true);
    expect(prOwnerOf(ws)?.id).toBe('worker');
    expect([...prNonOwnerIds(ws)].sort()).toEqual(['fork', 'review']);
  });

  it('skips a review an orchestrator requested, and falls back to the oldest chat when every chat is a review', () => {
    const requested = chat('asked', '2026-12-01T00:00:00.000Z', { title: 'Lyon', reviewRequestedBy: 'lead' });
    const worker = chat('worker', '2026-12-01T00:00:05.000Z');
    expect(prOwnerOf([requested, worker])?.id).toBe('worker');
    const a = chat('a', '2026-12-01T00:00:00.000Z', { title: 'Review' });
    const b = chat('b', '2026-12-01T00:00:01.000Z', { title: 'Review' });
    expect(prOwnerOf([b, a])?.id).toBe('a');
  });

  it('moves to the next chat when the owner is archived, and leaves a lone chat alone', () => {
    const ws = workspace(true).map((t) => (t.id === 'worker' ? { ...t, status: 'archived' as const } : t));
    expect(prOwnerOf(ws)?.id).toBe('fork');
    expect([...prNonOwnerIds(ws)]).toEqual(['review']);
    expect(prNonOwnerIds([chat('solo', '2026-12-01T00:00:00.000Z')]).size).toBe(0);
  });

  it('groups by checkout, so a trailing slash is the same workspace', () => {
    const a = chat('a', '2026-12-01T00:00:00.000Z', { worktreePath: '/wt/one/' });
    const b = chat('b', '2026-12-01T00:00:01.000Z', { worktreePath: '/wt/one' });
    expect([...prNonOwnerIds([a, b])]).toEqual(['b']);
  });

  it("a non-owner's failing CI is its quiet label, not its state; its own error still fails it", () => {
    const t = chat('fork', '2026-12-01T00:00:00.000Z', { prChecksFailed: true });
    expect(chatAttention(t).attention).toBe('failed');
    expect(chatAttention(t, { prOwner: false }).attention).toBe('idle');
    expect(chatAttention({ ...t, status: 'error', lastError: 'boom' }, { prOwner: false })).toMatchObject({ attention: 'failed', cause: 'error' });
  });
});

describe('Needs you: one CI row per pull request', () => {
  it('a worker, its review chat and a fork with one failing PR give one row, on the worker', () => {
    const rows = listNeedsYouChats(workspace(true));
    expect(rows.map((r) => [r.thread.id, r.source])).toEqual([['worker', 'ci']]);
  });

  it('clears when CI is fixed', () => {
    expect(listNeedsYouChats(workspace(false))).toEqual([]);
  });

  it('two workspaces with two failing PRs give two rows', () => {
    const rows = listNeedsYouChats([
      ...workspace(true),
      ...workspace(true, { path: '/wt/two', prUrl: OTHER, prefix: 'b-' }),
    ]);
    expect(rows.map((r) => r.thread.id).sort()).toEqual(['b-worker', 'worker']);
  });

  it('a review chat that itself errored is still its own row', () => {
    const ws = workspace(true).map((t) => (t.id === 'review' ? { ...t, status: 'error' as const, lastError: 'gh timed out' } : t));
    expect(listNeedsYouChats(ws).map((r) => [r.thread.id, r.source]).sort()).toEqual([
      ['review', 'error'],
      ['worker', 'ci'],
    ]);
  });
});

describe('notifications: one failed note per pull request', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-pr-owner-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('CI turning red notifies the worker once, not its review chat or fork; green clears it', () => {
    const fields = {
      sourceType: 'branch' as const,
      sourceRef: 'feature',
      branchName: 'feature',
      worktreePath: join(dataDir, 'wt'),
      repoPath: '/tmp/sideboard',
      agent: 'claude' as const,
      prUrl: PR,
      prState: 'OPEN',
    };
    const worker = createEmptyThread({ ...fields, title: 'worker' });
    writeThread(worker);
    const review = createEmptyThread({ ...fields, title: 'Review' });
    writeThread({ ...review, createdAt: '2000-01-01T00:00:00.000Z' });
    const fork = createEmptyThread({ ...fields, title: 'Arsenal' });
    writeThread({ ...fork, createdAt: '2999-01-01T00:00:00.000Z' });

    const before = liveAttentionStates();
    for (const id of [worker.id, review.id, fork.id]) updateThread(id, { prChecksFailed: true });
    const red = attentionNotes({ event: null, before, after: liveAttentionStates() });
    expect(red.notes.filter((n) => n.kind === 'failed').map((n) => n.chatId)).toEqual([worker.id]);

    for (const id of [worker.id, review.id, fork.id]) updateThread(id, { prChecksFailed: false });
    const after = liveAttentionStates();
    expect([...after.values()].some((state) => state === 'failed')).toBe(false);
  });
});
