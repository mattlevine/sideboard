import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { join as joinPath } from 'node:path';
import { markChatSeen, readChatSeenMap } from '../store/chat-seen.js';
import { createEmptyThread, updateThread, writeThread } from '../store/thread-store.js';
import { isPhoneBoardDataFile, phoneBoardKey } from './phone-board-sync.js';
import { listPhoneSidebar, type PhoneChatSummary } from './phone-chats.js';
import { emitChatTurn, setPhoneOpenChat } from './phone-live.js';
import { refreshPhoneReviewPrs, resetPhoneReviewPrSnapshot } from './phone-review-prs.js';

describe('phone list attention', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-phone-attention-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    resetPhoneReviewPrSnapshot();
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('sends each chat its attention state: a failed worker sits in Needs you, an unseen turn is ready for review', () => {
    const thread = createEmptyThread({
      title: 'worker',
      sourceType: 'branch',
      sourceRef: 'worker',
      branchName: 'thread/worker',
      worktreePath: join(dataDir, 'wt-worker'),
      repoPath: '/tmp/sideboard',
      agent: 'claude',
    });
    writeThread(thread);
    const row = () =>
      listPhoneSidebar().projects.flatMap((p) => p.worktrees.flatMap((w) => w.chats)).find((chat) => chat.id === thread.id);
    expect(row()).toMatchObject({ attention: 'idle' });
    updateThread(thread.id, { status: 'running' });
    expect(row()).toMatchObject({ attention: 'working' });
    updateThread(thread.id, { status: 'error', lastError: 'gh: authentication required' });
    expect(row()).toMatchObject({ attention: 'failed', needsYou: true, blockedReason: 'gh: authentication required' });
    const later = new Date(Date.parse(thread.createdAt) + 60_000).toISOString();
    updateThread(thread.id, { status: 'idle', lastError: null, messages: [{ role: 'agent', text: 'Done.', ts: later }] });
    expect(row()).toMatchObject({ attention: 'ready_for_review' });
    expect(row()?.needsYou).toBeUndefined();
    markChatSeen(thread.id, later);
    expect(row()).toMatchObject({ attention: 'idle' });
  });

  const worker = (title: string, extra: Parameters<typeof createEmptyThread>[0] extends infer T ? Partial<T> : never = {}) => {
    const thread = createEmptyThread({
      title,
      sourceType: 'branch',
      sourceRef: title,
      branchName: `thread/${title}`,
      worktreePath: join(dataDir, `wt-${title}`),
      repoPath: '/tmp/sideboard',
      agent: 'claude',
      ...extra,
    });
    writeThread(thread);
    return thread;
  };
  const rowOf = (id: string) =>
    listPhoneSidebar().projects.flatMap((p) => p.worktrees.flatMap((w) => w.chats)).find((chat) => chat.id === id);

  it('a chat whose PR waits on your review is ready for review on the phone too', async () => {
    const thread = worker('review-212', { sourceType: 'pr', sourceRef: '212' });
    expect(rowOf(thread.id)).toMatchObject({ attention: 'idle' });
    await refreshPhoneReviewPrs({
      repos: () => [{ path: '/tmp/sideboard', name: 'sideboard' }],
      threads: () => [thread],
      listMine: async () => [{ number: 212, title: 'billing', url: 'https://github.com/o/r/pull/212', headRefName: 'b', isDraft: false }] as never,
    });
    expect(rowOf(thread.id)).toMatchObject({ attention: 'ready_for_review' });
  });

  it("a workspace's failing CI is one Needs you row on the phone: the worker, not its review chat or fork", () => {
    const shared = { worktreePath: join(dataDir, 'wt-shared'), prUrl: 'https://github.com/o/r/pull/7', prState: 'OPEN', prChecksFailed: true };
    const review = worker('Review', shared);
    writeThread({ ...review, createdAt: '2000-01-01T00:00:00.000Z' });
    const owner = worker('owner', shared);
    const fork = worker('Arsenal', shared);
    writeThread({ ...fork, createdAt: '2999-01-01T00:00:00.000Z' });
    expect(rowOf(owner.id)).toMatchObject({ attention: 'failed', needsYou: true, blockedReason: 'CI failing' });
    expect(rowOf(review.id)?.needsYou).toBeUndefined();
    expect(rowOf(fork.id)?.needsYou).toBeUndefined();
    expect(rowOf(fork.id)?.attention).not.toBe('failed');
    for (const id of [review.id, owner.id, fork.id]) updateThread(id, { prChecksFailed: false });
    expect(rowOf(owner.id)?.needsYou).toBeUndefined();
  });

  it('a crash shows as failed on the phone, with its note', () => {
    const thread = worker('crashy');
    updateThread(thread.id, { status: 'stopped', lastError: 'Process died (agent exited)', stop: { kind: 'crash', reason: 'Process died (agent exited)', at: thread.createdAt } });
    expect(rowOf(thread.id)).toMatchObject({ attention: 'failed', needsYou: true, blockedReason: 'Process died (agent exited)' });
  });

  it('the board key changes when only the attention state does, and the marks file is watched', () => {
    const row: PhoneChatSummary = { id: 'c', title: 'c', status: 'idle', preview: '', updatedAt: 't0', agent: 'claude' };
    const key = (attention: PhoneChatSummary['attention']) =>
      phoneBoardKey({ orchestration: [], projects: [{ path: '/p', name: 'p', worktrees: [{ label: 'w', chats: [{ ...row, attention }] }] }] } as never);
    expect(key('ready_for_review')).not.toBe(key('idle'));
    expect(isPhoneBoardDataFile(joinPath(dataDir, 'chat-seen.json'))).toBe(true);
  });

  it('a delivered reply is seen only while the chat is still open on a connected phone', () => {
    const thread = worker('phone-sent');
    updateThread(thread.id, { status: 'stopped' });
    const deliver = () => emitChatTurn({ onOutbound: () => undefined }, thread.id, thread.id);
    // The phone left for the chat list, or disconnected, before the reply landed.
    setPhoneOpenChat(null);
    deliver();
    expect(readChatSeenMap()[thread.id]).toBeUndefined();
    // Another chat is open on the phone.
    setPhoneOpenChat('someone-else');
    deliver();
    expect(readChatSeenMap()[thread.id]).toBeUndefined();
    // Still open on the phone. Opening marks it too, so park the mark in the past first.
    setPhoneOpenChat(thread.id);
    markChatSeen(thread.id, '2000-01-01T00:00:00.000Z', { force: true });
    deliver();
    expect(readChatSeenMap()[thread.id]! > '2000-01-01T00:00:00.000Z').toBe(true);
    setPhoneOpenChat(null);
  });
});
