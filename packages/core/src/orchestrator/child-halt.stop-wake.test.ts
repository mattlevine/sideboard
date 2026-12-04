import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyThread, readThread, writeThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import type { Thread } from '../types/thread.js';
import { Orchestrator } from './orchestrator.js';
import {
  childHaltNotice,
  notifyParentOfChildHalt,
  resetChildHaltNotifications,
  shouldNotifyParentOfChildHalt,
} from './child-halt.js';

/** A person's Stop never wakes a parent; errors and crashes still do. */
describe('child halt: who wakes the parent', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-stop-wake-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    resetChildHaltNotifications();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function orchestration(title: string, extra: Partial<Thread> = {}): Thread {
    mkdirSync(join(dataDir, 'global'), { recursive: true });
    const t = {
      ...createEmptyThread({
        title,
        sourceType: 'orchestration',
        sourceRef: 'Coordinate',
        branchName: 'global',
        worktreePath: join(dataDir, 'global'),
        repoPath: GLOBAL_WORKSPACE_ID,
        agent: 'claude',
        parentThreadId: extra.parentThreadId ?? null,
      }),
      ...extra,
    };
    writeThread(t);
    return t;
  }

  /** Chief of Staff plus an orchestrator created from the UI (parented under it). */
  function seedUiOrchestrator() {
    const root = orchestration('Chief of Staff', { rootOrchestrator: true });
    const child = orchestration('Release', { parentThreadId: root.id });
    return { root, child };
  }

  function seedWorktreeChild(parentId: string): Thread {
    mkdirSync(join(dataDir, 'wt'), { recursive: true });
    const child = createEmptyThread({
      title: 'Fix panel',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/fix',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
      parentThreadId: parentId,
    });
    writeThread(child);
    return child;
  }

  function liveTurn(orch: Orchestrator, id: string) {
    const internal = orch as unknown as {
      activeTurns: Map<string, { pid: number; kill: () => void; done: Promise<unknown> }>;
    };
    internal.activeTurns.set(id, {
      pid: 1,
      kill: () => undefined,
      done: Promise.resolve({ exitCode: 143, sessionId: null, assistantText: '', parts: [], usage: null }),
    });
  }

  it('desktop Stop on a UI-created orchestrator does not wake the Chief of Staff', () => {
    const { child } = seedUiOrchestrator();
    const orch = new Orchestrator();
    const send = vi.spyOn(orch, 'send');
    liveTurn(orch, child.id);
    orch.stop(child.id, { clearQueue: false, notifyParent: false });
    expect(send).not.toHaveBeenCalled();
    expect(readThread(child.id)?.status).toBe('stopped');
  });

  it('a stopped orchestrator never wakes its parent, even from a stop path that forgot notifyParent', () => {
    const { child } = seedUiOrchestrator();
    const orch = new Orchestrator();
    const send = vi.spyOn(orch, 'send');
    liveTurn(orch, child.id);
    orch.stop(child.id);
    expect(send).not.toHaveBeenCalled();
  });

  it('an orchestrator error still wakes the Chief of Staff, as "child orchestrator"', () => {
    const { root, child } = seedUiOrchestrator();
    const sends: Array<{ id: string; prompt: string }> = [];
    const send = async (id: string, prompt: string) => {
      sends.push({ id, prompt });
    };
    expect(notifyParentOfChildHalt(readThread(child.id)!, 'error', send)).toBe(true);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.id).toBe(root.id);
    expect(sends[0]!.prompt).toContain('child orchestrator');
    expect(sends[0]!.prompt).not.toContain('child worktree');
  });

  it('an orchestrator whose agent process died still wakes the Chief of Staff', () => {
    const { root, child } = seedUiOrchestrator();
    expect(shouldNotifyParentOfChildHalt({ child, parent: root, status: 'stopped' })).toBe(false);
    expect(
      shouldNotifyParentOfChildHalt({ child, parent: root, status: 'stopped', crashed: true }),
    ).toBe(true);
  });

  it('desktop Stop on a worktree chat does not wake its orchestrator', () => {
    const { child: orchestrator } = seedUiOrchestrator();
    const worktree = seedWorktreeChild(orchestrator.id);
    const orch = new Orchestrator();
    const send = vi.spyOn(orch, 'send');
    liveTurn(orch, worktree.id);
    orch.stop(worktree.id, { clearQueue: false, notifyParent: false });
    expect(send).not.toHaveBeenCalled();
  });

  it('a worktree child still says "child worktree"', () => {
    const { child: orchestrator } = seedUiOrchestrator();
    expect(childHaltNotice(seedWorktreeChild(orchestrator.id), 'error')).toContain('child worktree');
  });
});
