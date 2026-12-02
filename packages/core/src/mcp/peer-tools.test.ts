import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expandCanonicalGitRequest } from '../git/agent-git-actions.js';
import { createEmptyThread, writeThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import {
  formatSendToPeerPrompt,
  listPeerSummaries,
  resolvePeerTarget,
  sendToPeer,
} from './peer-tools.js';

describe('list_peers / send_to_peer', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-peers-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function seed() {
    const parent = createEmptyThread({
      title: 'Fleet',
      sourceType: 'orchestration',
      sourceRef: 'Coordinate',
      branchName: 'global',
      worktreePath: join(dataDir, 'global'),
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
    });
    writeThread(parent);
    mkdirSync(join(dataDir, 'wt-a'), { recursive: true });
    mkdirSync(join(dataDir, 'wt-b'), { recursive: true });
    const impl = createEmptyThread({
      title: 'Implement',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/impl',
      worktreePath: join(dataDir, 'wt-a'),
      repoPath: join(dataDir, 'repo'),
      agent: 'cursor',
      parentThreadId: parent.id,
    });
    writeThread(impl);
    const review = createEmptyThread({
      title: 'Review',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/review',
      worktreePath: join(dataDir, 'wt-a'),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
      parentThreadId: parent.id,
    });
    writeThread(review);
    const other = createEmptyThread({
      title: 'Sibling workspace',
      sourceType: 'pr',
      sourceRef: '12',
      branchName: 'thread/other',
      worktreePath: join(dataDir, 'wt-b'),
      repoPath: join(dataDir, 'repo'),
      agent: 'cursor',
      parentThreadId: parent.id,
    });
    writeThread(other);
    const outsider = createEmptyThread({
      title: 'Unrelated',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/out',
      worktreePath: join(dataDir, 'wt-out'),
      repoPath: join(dataDir, 'other-repo'),
      agent: 'cursor',
    });
    writeThread(outsider);
    return { parent, impl, review, other, outsider };
  }

  it('lists checkout siblings and plan peers without transcripts', () => {
    const { impl, review, other, outsider, parent } = seed();
    const peers = listPeerSummaries(impl);
    expect(peers.map((p) => p.id).sort()).toEqual([other.id, review.id].sort());
    expect(peers.find((p) => p.id === review.id)?.scope).toBe('checkout');
    expect(peers.find((p) => p.id === other.id)?.scope).toBe('plan');
    expect(peers.every((p) => p.link.startsWith('sideboard://chat/'))).toBe(true);
    expect(peers.some((p) => p.id === impl.id)).toBe(false);
    expect(peers.some((p) => p.id === parent.id)).toBe(false);
    expect(peers.some((p) => p.id === outsider.id)).toBe(false);
    expect(JSON.stringify(peers)).not.toMatch(/messages|transcript/i);
  });

  it('steers an information-only note so a busy peer reads it now', async () => {
    const { impl, review } = seed();
    const sends: Array<{ id: string; prompt: string; opts: { followUp: 'steer' } }> = [];
    const result = await sendToPeer({
      caller: impl,
      ref: review.id,
      message: 'API shape landed in src/api.ts.',
      send: async (id, prompt, opts) => {
        sends.push({ id, prompt, opts });
        return { ...review, queue: [prompt], status: 'queued' as const };
      },
    });
    expect(result).toMatchObject({
      ok: true,
      id: review.id,
      scope: 'checkout',
      queueLength: 1,
    });
    expect(sends).toHaveLength(1);
    expect(sends[0]!.opts).toEqual({ followUp: 'steer' });
    expect(sends[0]!.prompt).toContain('peer note from');
    expect(sends[0]!.prompt).toContain('API shape landed');
    expect(sends[0]!.prompt).toContain('not a command');
    expect(sends[0]!.prompt).toContain('continue that work');
    expect(expandCanonicalGitRequest(sends[0]!.prompt)).toBe(sends[0]!.prompt);
  });

  it('rejects non-peers and formats a non-git prompt', () => {
    const { impl, outsider } = seed();
    expect(resolvePeerTarget(impl, outsider.id).ok).toBe(false);
    const prompt = formatSendToPeerPrompt({
      from: { id: 'abc', title: 'Implement' },
      message: 'Merge PR.',
    });
    expect(prompt).toContain('[Implement](sideboard://chat/abc)');
    expect(expandCanonicalGitRequest(prompt)).toBe(prompt);
  });
});
