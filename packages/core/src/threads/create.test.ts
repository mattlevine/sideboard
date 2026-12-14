import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execa } from 'execa';

vi.mock('../detect/detect.js', () => ({
  requireAgent: vi.fn(async () => ({
    kind: 'claude',
    installed: true,
    authenticated: true,
  })),
}));

vi.mock('../store/app-settings.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../store/app-settings.js')>();
  return {
    ...actual,
    resolveNewThreadOptions: (opts: {
      agent?: string;
      model?: string | null;
      effort?: string;
      fast?: boolean;
    }) => ({
      agent: opts.agent ?? 'claude',
      model: opts.model ?? null,
      effort: opts.effort ?? 'high',
      fast: Boolean(opts.fast),
    }),
    cowboyModeEnabled: () => true,
    isAbleTimeConnected: () => false,
    getIssueSource: () => 'linear',
  };
});

const { createThreadWorktree, getPr, getPrForHeadBranch, fetchPrHead } = vi.hoisted(() => ({
  createThreadWorktree: vi.fn(),
  getPr: vi.fn(),
  getPrForHeadBranch: vi.fn(),
  fetchPrHead: vi.fn(),
}));

vi.mock('../git/worktree.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../git/worktree.js')>();
  return {
    ...actual,
    createThreadWorktree,
    getPr,
    getPrForHeadBranch,
    fetchPrHead,
  };
});

import { createEmptyThread, writeThread } from '../store/thread-store.js';
import { createThread } from './create.js';

describe('createThread cowboy', () => {
  let dataDir: string;
  let repo: string;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-cowboy-data-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    createThreadWorktree.mockReset();
    getPr.mockReset();
    getPrForHeadBranch.mockReset();
    fetchPrHead.mockReset();
    getPr.mockResolvedValue(null);
    getPrForHeadBranch.mockResolvedValue(null);
    fetchPrHead.mockResolvedValue(undefined);
    repo = mkdtempSync(join(tmpdir(), 'sideboard-cowboy-repo-'));
    await execa('git', ['init', '-b', 'main'], { cwd: repo });
    await execa('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await execa('git', ['config', 'user.name', 'Test'], { cwd: repo });
    writeFileSync(join(repo, 'README.md'), 'hi\n');
    await execa('git', ['add', 'README.md'], { cwd: repo });
    await execa('git', ['commit', '-m', 'init'], { cwd: repo });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  it('uses the project folder on main and does not add a worktree', async () => {
    const thread = await createThread({
      sourceType: 'branch',
      sourceRef: 'default',
      agent: 'claude',
      repoPath: repo,
      cowboy: true,
    });
    expect(thread.cowboy).toBe(true);
    expect(thread.worktreePath).toBe(thread.repoPath);
    expect(thread.branchName).toBe('main');
    expect(thread.worktreePath).toContain('sideboard-cowboy-repo-');
    expect(createThreadWorktree).not.toHaveBeenCalled();
  });

  it('copies create-modal image drops into .context/attachments', async () => {
    const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    const thread = await createThread({
      sourceType: 'branch',
      sourceRef: 'default',
      agent: 'claude',
      repoPath: repo,
      cowboy: true,
      attachments: [
        {
          id: 'shot',
          name: 'Screenshot.png',
          kind: 'file',
          previewDataUrl: `data:image/png;base64,${png.toString('base64')}`,
          content:
            'Image attached: Screenshot.png\nThe image is shown in the composer; copy it into the worktree if you need to inspect pixels.',
        },
      ],
    });
    expect(thread.attachments[0]?.path).toBe('.context/attachments/Screenshot.png');
    expect(
      existsSync(join(thread.worktreePath, '.context', 'attachments', 'Screenshot.png')),
    ).toBe(true);
  });

  it('refuses cowboy when the checkout is not the default branch', async () => {
    await execa('git', ['checkout', '-b', 'feat'], { cwd: repo });
    await expect(
      createThread({
        sourceType: 'branch',
        sourceRef: 'default',
        agent: 'claude',
        repoPath: repo,
        cowboy: true,
      }),
    ).rejects.toThrow(/Switch that checkout to main/);
    expect(createThreadWorktree).not.toHaveBeenCalled();
  });
});

describe('createThread reuses a live named branch', () => {
  let dataDir: string;
  let repo: string;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-reuse-data-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    createThreadWorktree.mockReset();
    getPr.mockReset();
    getPrForHeadBranch.mockReset();
    fetchPrHead.mockReset();
    getPr.mockResolvedValue(null);
    getPrForHeadBranch.mockResolvedValue(null);
    fetchPrHead.mockResolvedValue(undefined);
    createThreadWorktree.mockResolvedValue({
      branchName: 'thread/new',
      worktreePath: join(tmpdir(), 'sideboard-reuse-wt'),
    });
    repo = mkdtempSync(join(tmpdir(), 'sideboard-reuse-repo-'));
    await execa('git', ['init', '-b', 'main'], { cwd: repo });
    await execa('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await execa('git', ['config', 'user.name', 'Test'], { cwd: repo });
    writeFileSync(join(repo, 'README.md'), 'hi\n');
    await execa('git', ['add', 'README.md'], { cwd: repo });
    await execa('git', ['commit', '-m', 'init'], { cwd: repo });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  it('returns the existing live thread for the same named branch', async () => {
    const existing = createEmptyThread({
      title: 'Already open',
      sourceType: 'branch',
      sourceRef: 'feat/login',
      branchName: 'thread/limon',
      worktreePath: join(repo, 'wt'),
      repoPath: repo,
      agent: 'claude',
    });
    writeThread(existing);
    const again = await createThread({
      sourceType: 'branch',
      sourceRef: 'feat/login',
      agent: 'claude',
      repoPath: repo,
    });
    expect(again.id).toBe(existing.id);
    expect(createThreadWorktree).not.toHaveBeenCalled();
  });

  it('still creates a new worktree from the default branch', async () => {
    const existing = createEmptyThread({
      title: 'From default',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/other',
      worktreePath: join(repo, 'wt'),
      repoPath: repo,
      agent: 'claude',
    });
    writeThread(existing);
    const next = await createThread({
      sourceType: 'branch',
      sourceRef: 'default',
      agent: 'claude',
      repoPath: repo,
    });
    expect(next.id).not.toBe(existing.id);
    expect(createThreadWorktree).toHaveBeenCalled();
  });

  it('reuses a branch worktree when creating from its attached PR', async () => {
    const existing = createEmptyThread({
      title: 'Already open',
      sourceType: 'branch',
      sourceRef: 'feat/login',
      branchName: 'thread/limon',
      worktreePath: join(repo, 'wt'),
      repoPath: repo,
      agent: 'claude',
      prUrl: 'https://github.com/acme/app/pull/9',
    });
    writeThread(existing);
    const again = await createThread({
      sourceType: 'pr',
      sourceRef: '9',
      agent: 'claude',
      repoPath: repo,
    });
    expect(again.id).toBe(existing.id);
    expect(createThreadWorktree).not.toHaveBeenCalled();
    expect(getPr).not.toHaveBeenCalled();
  });

  it('reuses a PR worktree when creating from its head branch', async () => {
    const existing = createEmptyThread({
      title: 'PR worktree',
      sourceType: 'pr',
      sourceRef: '9',
      branchName: 'thread/other',
      worktreePath: join(repo, 'wt'),
      repoPath: repo,
      agent: 'claude',
      prUrl: 'https://github.com/acme/app/pull/9',
    });
    writeThread(existing);
    getPrForHeadBranch.mockResolvedValue({
      number: 9,
      title: 'Login',
      headRefName: 'feat/login',
      url: 'https://github.com/acme/app/pull/9',
      isCrossRepository: false,
    });
    const again = await createThread({
      sourceType: 'branch',
      sourceRef: 'feat/login',
      agent: 'claude',
      repoPath: repo,
    });
    expect(again.id).toBe(existing.id);
    expect(createThreadWorktree).not.toHaveBeenCalled();
  });

  it('does not reuse when reuseExisting is false', async () => {
    const existing = createEmptyThread({
      title: 'Source',
      sourceType: 'branch',
      sourceRef: 'feat/login',
      branchName: 'thread/limon',
      worktreePath: join(repo, 'wt'),
      repoPath: repo,
      agent: 'claude',
    });
    writeThread(existing);
    const next = await createThread({
      sourceType: 'branch',
      sourceRef: 'feat/login',
      agent: 'claude',
      repoPath: repo,
      reuseExisting: false,
    });
    expect(next.id).not.toBe(existing.id);
    expect(createThreadWorktree).toHaveBeenCalled();
  });

  it('puts the ticket id in the worktree slug and branch', async () => {
    createThreadWorktree.mockResolvedValue({
      branchName: 'eng-12-ajax',
      worktreePath: join(tmpdir(), 'sideboard-ticket-wt'),
    });
    await createThread({
      sourceType: 'ticket',
      sourceRef: 'ENG-12',
      agent: 'claude',
      repoPath: repo,
    });
    expect(createThreadWorktree).toHaveBeenCalled();
    const slug = (createThreadWorktree.mock.calls[0]?.[0] as { slug?: string })?.slug;
    expect(slug).toMatch(/^eng-12-/);
  });

  it('names a ticket workspace for the ticket: key and title', async () => {
    createThreadWorktree.mockResolvedValue({
      branchName: 'eng-12-ajax',
      worktreePath: join(tmpdir(), 'sideboard-ticket-title-wt'),
    });
    const thread = await createThread({
      sourceType: 'ticket',
      sourceRef: 'ENG-12',
      agent: 'claude',
      repoPath: repo,
      title: 'Fix login redirect',
    });
    expect(thread.title).toBe('ENG-12 Fix login redirect');
    expect(thread.userSetTitle).toBe(true);
  });
});

describe('createThread from PR stores draft and labels', () => {
  let dataDir: string;
  let repo: string;

  beforeEach(async () => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-pr-create-data-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    createThreadWorktree.mockReset();
    getPr.mockReset();
    getPrForHeadBranch.mockReset();
    fetchPrHead.mockReset();
    getPrForHeadBranch.mockResolvedValue(null);
    fetchPrHead.mockResolvedValue(undefined);
    createThreadWorktree.mockResolvedValue({
      branchName: 'thread/ajax',
      worktreePath: join(tmpdir(), 'sideboard-pr-create-wt'),
    });
    repo = mkdtempSync(join(tmpdir(), 'sideboard-pr-create-repo-'));
    await execa('git', ['init', '-b', 'main'], { cwd: repo });
    await execa('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
    await execa('git', ['config', 'user.name', 'Test'], { cwd: repo });
    writeFileSync(join(repo, 'README.md'), 'hi\n');
    await execa('git', ['add', 'README.md'], { cwd: repo });
    await execa('git', ['commit', '-m', 'init'], { cwd: repo });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(repo, { recursive: true, force: true });
  });

  it('persists isDraft and labels from getPr', async () => {
    getPr.mockResolvedValue({
      number: 12,
      title: 'WIP login',
      headRefName: 'feat/login',
      url: 'https://github.com/acme/app/pull/12',
      isCrossRepository: false,
      isDraft: true,
      labels: ['eng-review'],
      author: { login: 'sam' },
    });
    const thread = await createThread({
      sourceType: 'pr',
      sourceRef: '12',
      agent: 'claude',
      repoPath: repo,
    });
    expect(thread.prIsDraft).toBe(true);
    expect(thread.prLabels).toEqual(['eng-review']);
    expect(thread.prAuthorLogin).toBe('sam');
    expect(fetchPrHead).toHaveBeenCalled();
    // Named for the PR from the start, not the soccer nickname.
    expect(thread.prTitle).toBe('WIP login');
  });
});
