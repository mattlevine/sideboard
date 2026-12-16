import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createEmptyThread, writeThread } from '../store/thread-store.js';

const createThread = vi.hoisted(() => vi.fn());
vi.mock('../threads/create.js', () => ({ createThread }));

import { listPhoneSidebar } from './phone-chats.js';

// The phone list shows the same Closed pill as the desktop sidebar.
describe('phone sidebar Closed badge', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-phone-closed-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('labels a PR closed without merging Closed, and a reopened one by its normal state', () => {
    const shut = createEmptyThread({
      title: 'shut',
      sourceType: 'branch',
      sourceRef: 'shut',
      branchName: 'thread/shut',
      worktreePath: '/tmp/sideboard-shut',
      repoPath: '/tmp/sideboard',
      agent: 'claude',
      prUrl: 'https://github.com/acme/app/pull/9',
      prState: 'CLOSED',
      prAuthorLogin: 'matt',
    });
    writeThread(shut);
    const badgeOf = (login: string) =>
      listPhoneSidebar(login)
        .projects.find((row) => row.path === '/tmp/sideboard')
        ?.worktrees.find((worktree) => worktree.chats.some((chat) => chat.id === shut.id))?.badge;
    // Closed needs no viewer login, like New and Merged.
    expect(badgeOf('')).toEqual({ id: 'closed', label: 'Closed', title: 'Closed without merging' });

    writeThread({ ...shut, prState: 'OPEN', prIsDraft: true });
    expect(badgeOf('matt')).toEqual({ id: 'draft', label: 'Draft', title: 'Draft pull request' });
  });
});
