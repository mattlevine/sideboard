import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getOrchestrator } from '../orchestrator/orchestrator.js';
import { asPerson } from '../store/person-turn.js';
import { readThread } from '../store/thread-store.js';
import type { ThreadAttachment } from '../types/thread.js';
import { cloudLink, linkCloudChat } from './cloud-led.js';
import { buildCloudWorktree, openCloudChat, recordCloudChat } from './cloud-led-worktree.js';

/**
 * C2 (docs/system/self-hosted-cloud.md §26.5): a cloud chat whose worktree
 * waits. Real git, thread store and orchestrator; no cloud.
 */

describe('a cloud chat’s worktree, made when it is needed', { timeout: 60_000 }, () => {
  let dir: string;
  let repo: string;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'cloud-led-wt-'));
    repo = join(dir, 'app');
    vi.stubEnv('HOME', join(dir, 'home'));
    vi.stubEnv('SIDEBOARD_APP_DATA', join(dir, 'data'));
    vi.stubEnv('SIDEBOARD_CLOUD_DIR', join(dir, 'cloud'));
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => execa('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd: repo });
    await git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'README.md'), 'app\n');
    await git('add', '-A');
    await git('commit', '-qm', 'start');
    await git('checkout', '-qb', 'feature');
    writeFileSync(join(repo, 'feature.txt'), 'from the cloud’s branch\n');
    await git('add', '-A');
    await git('commit', '-qm', 'feature');
    await git('checkout', '-q', 'main');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  async function record(branch: string, chatId = 'main') {
    const thread = await recordCloudChat({ repoPath: repo, branch, title: 'Cloud work', agent: 'claude' });
    linkCloudChat(thread.id, { workspaceId: `w-${thread.id}`, chatId, startedBy: 'person', pending: { worktreePath: thread.worktreePath, branch } });
    return thread;
  }

  const file = (path: string): ThreadAttachment => ({ id: 'a', kind: 'file', name: 'notes.txt', path }) as ThreadAttachment;

  it('is a chat with no folder until the person opens it', async () => {
    const thread = await record('feature');
    expect(existsSync(thread.worktreePath)).toBe(false);
    // Not there yet is not missing.
    await getOrchestrator().reconcile(undefined, { drainQueues: false });
    expect(readThread(thread.id)!.status).toBe('idle');

    expect(openCloudChat(thread.id)).toEqual({ worktree: 'making' });
    await buildCloudWorktree(thread.id);
    const made = readThread(thread.id)!;
    expect(existsSync(join(made.worktreePath, 'feature.txt'))).toBe(true);
    expect(made.branchName).toBe(thread.branchName);
    expect(cloudLink(thread.id)!.pending).toBeUndefined();
    expect(openCloudChat(thread.id)).toEqual({ worktree: 'ready' });
  });

  it('starts from the default branch when only the cloud has the branch, and can be archived before it exists', async () => {
    const only = await record('cloud-only');
    await buildCloudWorktree(only.id);
    expect(existsSync(join(readThread(only.id)!.worktreePath, 'README.md'))).toBe(true);

    const gone = await record('feature');
    await getOrchestrator().archive(gone.id);
    expect(readThread(gone.id)!.status).toBe('archived');
    await getOrchestrator().restore(gone.id);
    expect(readThread(gone.id)!.status).toBe('idle');
    expect(existsSync(gone.worktreePath)).toBe(false);
  });

  it('refuses a file from this Mac rather than sending without it', async () => {
    const thread = await record('feature');
    const orch = getOrchestrator();
    const source = join(dir, 'notes.txt');
    writeFileSync(source, 'notes\n');
    expect(() => orch.setAttachments(thread.id, [file(source)])).toThrow('cannot take attachments');
    expect(() => orch.attachComposerFiles(thread.id, { absolutePaths: [source] })).toThrow('cannot take attachments');
    await expect(asPerson(() => orch.send(thread.id, 'read this', { attachments: [file(source)] }))).rejects.toThrow('cannot take attachments');
    expect(readThread(thread.id)!.queue).toEqual([]);
    expect(existsSync(thread.worktreePath)).toBe(false);
    // Removing is fine.
    expect(orch.setAttachments(thread.id, []).attachments).toEqual([]);
  });

  it('says why when the copy cannot be made', async () => {
    const thread = await record('feature');
    rmSync(join(repo, '.git'), { recursive: true, force: true });
    openCloudChat(thread.id);
    await vi.waitFor(() => expect(openCloudChat(thread.id)).toMatchObject({ worktree: 'failed', why: expect.any(String) }), { timeout: 20_000 });
    expect(cloudLink(thread.id)!.pending).toBeDefined();
  });
});
