import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyThread, readThread, writeThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import type { Thread } from '../types/thread.js';

const spawnAgentTurn = vi.hoisted(() => vi.fn());
const notifyParentOfChildHalt = vi.hoisted(() =>
  vi.fn((_child: unknown, _status: string, _send?: unknown) => true),
);

vi.mock('../agents/spawn.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../agents/spawn.js')>();
  return { ...actual, spawnAgentTurn };
});

vi.mock('./child-halt.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./child-halt.js')>();
  return { ...actual, notifyParentOfChildHalt };
});

import { Orchestrator } from './orchestrator.js';

/** A Cursor turn that went idle before replying: empty, exit 2. */
const IDLE_BEFORE_REPLY = 'Cursor run failed: Cursor stopped responding before it replied';

describe('a Cursor child that fails again after its restart', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-crash-notify-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    spawnAgentTurn.mockReset();
    notifyParentOfChildHalt.mockClear();
    spawnAgentTurn.mockImplementation(
      async (_thread: Thread, _input: unknown, onEvent: (e: { type: string; data: string }) => void) => {
        onEvent({ type: 'stderr', data: IDLE_BEFORE_REPLY });
        return {
          pid: 0,
          kill: vi.fn(),
          done: Promise.resolve({ exitCode: 2, sessionId: null, assistantText: '', parts: [], usage: null }),
        };
      },
    );
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function seed(): { parent: Thread; child: Thread } {
    mkdirSync(join(dataDir, 'global'), { recursive: true });
    const parent = createEmptyThread({
      title: 'Coordinate',
      sourceType: 'orchestration',
      sourceRef: 'Coordinate',
      branchName: 'global',
      worktreePath: join(dataDir, 'global'),
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
    });
    writeThread(parent);
    mkdirSync(join(dataDir, 'wt'), { recursive: true });
    const child = createEmptyThread({
      title: 'Fix panel',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/fix',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'cursor',
      status: 'idle',
      parentThreadId: parent.id,
    });
    writeThread(child);
    return { parent, child };
  }

  it('restarts once, queues no second resume, and notifies the parent', async () => {
    const { child } = seed();
    const orch = new Orchestrator();
    const internal = orch as unknown as {
      runTurn: (threadId: string, prompt: string) => Promise<void>;
      crashContinued: Map<string, number>;
    };

    await internal.runTurn(child.id, 'fix the panel');

    // The original spawn and the in-turn restart; no continue was queued.
    expect(spawnAgentTurn).toHaveBeenCalledTimes(2);
    expect(internal.crashContinued.get(child.id)).toBe(1);
    expect(readThread(child.id)?.queue).toEqual([]);
    expect(readThread(child.id)?.status).toBe('error');
    expect(notifyParentOfChildHalt).toHaveBeenCalledTimes(1);
    expect(notifyParentOfChildHalt.mock.calls[0]?.[1]).toBe('error');
  });

  it('does not notify the parent while a resume is queued', async () => {
    const { child } = seed();
    // First spawn fails empty; the restart fails after replying, so it can
    // still take a continue (its own failure, with text and parts).
    spawnAgentTurn.mockImplementationOnce(
      async (_thread: Thread, _input: unknown, onEvent: (e: { type: string; data: string }) => void) => {
        onEvent({ type: 'stderr', data: IDLE_BEFORE_REPLY });
        return {
          pid: 0,
          kill: vi.fn(),
          done: Promise.resolve({ exitCode: 2, sessionId: null, assistantText: '', parts: [], usage: null }),
        };
      },
    );
    spawnAgentTurn.mockImplementationOnce(
      async (_thread: Thread, _input: unknown, onEvent: (e: { type: string; data: string }) => void) => {
        onEvent({ type: 'stderr', data: 'Cursor run failed (run-1): [unavailable] Error: premature close' });
        return {
          pid: 0,
          kill: vi.fn(),
          done: Promise.resolve({
            exitCode: 2,
            sessionId: null,
            assistantText: 'Reading the config.',
            parts: [{ type: 'text', text: 'Reading the config.' }],
            usage: null,
          }),
        };
      },
    );
    const orch = new Orchestrator();
    const internal = orch as unknown as {
      runTurn: (threadId: string, prompt: string) => Promise<void>;
      armDrain: (id: string) => void;
    };
    // Keep the queued continue in the queue so the test can see it.
    internal.armDrain = () => {};

    await internal.runTurn(child.id, 'fix the panel');

    expect(spawnAgentTurn).toHaveBeenCalledTimes(2);
    expect(readThread(child.id)?.queue[0]).toMatch(/Continue from where you left off/);
    expect(notifyParentOfChildHalt).not.toHaveBeenCalled();
  });
});
