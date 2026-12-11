import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyThread, readThread, writeThread } from '../store/thread-store.js';
import { Orchestrator } from './orchestrator.js';

/** An orchestrator a chat in Claude / Codex runs: Sideboard must never start its turn. */
describe('externalHost run guard', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-external-host-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    mkdirSync(join(dataDir, 'global'), { recursive: true });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function outsideOrchestrator(queue: string[]) {
    const thread = createEmptyThread({
      title: 'Relay',
      sourceType: 'orchestration',
      sourceRef: 'Ship the relay',
      branchName: 'global',
      worktreePath: join(dataDir, 'global'),
      repoPath: '__global__',
      agent: 'claude',
      queue,
      status: 'queued',
    });
    thread.externalHost = { label: 'Claude', sessionKey: 's1', pid: 1, claimedAt: '2026-12-01T00:00:00Z', lastSeenAt: '2026-12-01T00:00:00Z' };
    writeThread(thread);
    return thread;
  }

  it('holds the queue (the outside chat’s inbox) and never runs a turn', async () => {
    const thread = outsideOrchestrator(['Child Login flow is blocked: which API?']);
    const orch = new Orchestrator();
    const internal = orch as unknown as { runTurn: (id: string, p: string) => Promise<void>; drainQueue: (id: string) => Promise<void> };
    const runTurn = vi.fn().mockResolvedValue(undefined);
    internal.runTurn = runTurn;
    await internal.drainQueue(thread.id);
    expect(runTurn).not.toHaveBeenCalled();
    const after = readThread(thread.id)!;
    expect(after.queue).toEqual(['Child Login flow is blocked: which API?']);
    expect(after.status).toBe('idle');
  });

  it('a send (a wake, or a message typed in Sideboard) joins the held queue', async () => {
    const thread = outsideOrchestrator([]);
    const orch = new Orchestrator();
    const internal = orch as unknown as { runTurn: (id: string, p: string) => Promise<void> };
    const runTurn = vi.fn().mockResolvedValue(undefined);
    internal.runTurn = runTurn;
    await orch.send(thread.id, 'From the person: also handle retries');
    await new Promise((r) => setTimeout(r, 50));
    expect(runTurn).not.toHaveBeenCalled();
    expect(readThread(thread.id)!.queue).toEqual(['From the person: also handle retries']);
  });
});
