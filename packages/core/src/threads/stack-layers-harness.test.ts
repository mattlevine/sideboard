import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PrStack } from '../types/thread.js';

const stack = vi.hoisted(() => ({
  stackNumber: 7,
  trunk: 'main',
  currentIndex: 0,
  layers: [
    { position: 1, branchName: 'feat/a' },
    { position: 2, branchName: 'feat/b' },
  ],
}));
const requireAgent = vi.hoisted(() => vi.fn());
const checkouts = vi.hoisted(() => [] as Array<{ branch: string; path: string }>);

vi.mock('../detect/detect.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../detect/detect.js')>()),
  requireAgent,
}));
vi.mock('../git/stack.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../git/stack.js')>()),
  getPrStack: async () => stack as unknown as PrStack,
  detectGhStack: async () => ({ available: true }),
  addPrStackLayer: async () => {},
}));
vi.mock('../git/worktree.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../git/worktree.js')>()),
  resolveRepoRoot: async (path: string) => path,
  listWorktrees: async () => checkouts,
}));
vi.mock('../store/workspaces.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/workspaces.js')>()),
  ensureWorkspace: async () => {},
}));

const prevData = process.env.SIDEBOARD_APP_DATA;
let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sb-stack-harness-'));
  process.env.SIDEBOARD_APP_DATA = dataDir;
  process.env.SIDEBOARD_SECRET_VAULT = 'plain';
  // Layer 2's branch is already checked out, so no git worktree is made.
  checkouts.splice(0, checkouts.length, { branch: 'feat/b', path: dataDir });
  requireAgent.mockClear();
});

afterEach(() => {
  if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
  else process.env.SIDEBOARD_APP_DATA = prevData;
  delete process.env.SIDEBOARD_SECRET_VAULT;
  rmSync(dataDir, { recursive: true, force: true });
  vi.resetModules();
});

async function antigravityChat() {
  const store = await import('../store/thread-store.js');
  const chat = store.createEmptyThread({
    title: 'Arsenal',
    sourceType: 'branch',
    sourceRef: 'feat/a',
    branchName: 'feat/a',
    worktreePath: join(dataDir, 'wt'),
    repoPath: join(dataDir, 'repo'),
    agent: 'acp',
    acpHarness: 'antigravity',
  });
  store.writeThread(chat);
  return chat;
}

describe('stack layers from an Antigravity chat', () => {
  it('open on Antigravity', async () => {
    const chat = await antigravityChat();
    const { openPrStackLayers } = await import('./stack-layers.js');
    const { threads } = await openPrStackLayers({ threadRef: chat.id, layer: 2 });
    expect(threads[0]?.id).not.toBe(chat.id);
    expect(threads[0]).toMatchObject({ agent: 'acp', acpHarness: 'antigravity' });
    expect(requireAgent).toHaveBeenCalledWith('acp', { acpHarness: 'antigravity' });
  });

  it('are added on Antigravity', async () => {
    const chat = await antigravityChat();
    const { addStackLayerFromThread } = await import('./stack-layers.js');
    const { thread } = await addStackLayerFromThread({ threadRef: chat.id, branchName: 'feat/b' });
    expect(thread.id).not.toBe(chat.id);
    expect(thread).toMatchObject({ agent: 'acp', acpHarness: 'antigravity' });
  });
});
