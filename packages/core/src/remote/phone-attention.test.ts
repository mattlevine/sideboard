import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { markChatSeen } from '../store/chat-seen.js';
import { createEmptyThread, updateThread, writeThread } from '../store/thread-store.js';
import { listPhoneSidebar } from './phone-chats.js';

describe('phone list attention', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-phone-attention-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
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
});
