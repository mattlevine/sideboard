import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyThread, writeThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import type { Thread } from '../types/thread.js';
import { Orchestrator } from './orchestrator.js';
import { childHaltNotice, notifyParentOfChildHalt, resetChildHaltNotifications } from './child-halt.js';
import { notifyOrchestrator, resetNotifyOrchestratorForTests } from './notify-orchestrator.js';

/**
 * A sub-orchestrator wakes the orchestrator that created it, the same way a
 * workspace does. A person's Stop wakes no one; a crash does.
 */
describe('sub-orchestrator wakes', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-sub-orch-wake-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    resetChildHaltNotifications();
    resetNotifyOrchestratorForTests();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function orchestration(title: string, parentThreadId: string | null = null): Thread {
    mkdirSync(join(dataDir, 'global'), { recursive: true });
    const t = createEmptyThread({
      title,
      sourceType: 'orchestration',
      sourceRef: 'Coordinate',
      branchName: 'global',
      worktreePath: join(dataDir, 'global'),
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'claude',
      parentThreadId,
      subOrchestrator: parentThreadId ? true : undefined,
    });
    writeThread(t);
    return t;
  }

  function workspace(parentId: string): Thread {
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

  function recorder() {
    const sends: Array<{ id: string; prompt: string }> = [];
    const send = async (id: string, prompt: string) => {
      sends.push({ id, prompt });
    };
    return { sends, send };
  }

  it('a sub-orchestrator that errors wakes its parent as "child orchestrator"', () => {
    const release = orchestration('Release');
    const sub = orchestration('Release notes', release.id);
    const { sends, send } = recorder();
    expect(notifyParentOfChildHalt(sub, 'error', send)).toBe(true);
    expect(sends[0]!.id).toBe(release.id);
    expect(sends[0]!.prompt).toContain('child orchestrator');
    expect(childHaltNotice(workspace(release.id), 'error')).toContain('child worktree');
  });

  it('a top-level orchestrator that errors wakes no one', () => {
    const release = orchestration('Release');
    const { sends, send } = recorder();
    expect(notifyParentOfChildHalt(release, 'error', send)).toBe(false);
    expect(sends).toEqual([]);
  });

  it('a person stopping a sub-orchestrator does not wake its parent; a crash does', () => {
    const release = orchestration('Release');
    const sub = orchestration('Release notes', release.id);
    const { sends, send } = recorder();
    expect(notifyParentOfChildHalt(sub, 'stopped', send)).toBe(false);
    expect(notifyParentOfChildHalt(sub, 'stopped', send, { crashed: true })).toBe(true);
    expect(sends).toHaveLength(1);
  });

  it('ask_user on a sub-orchestrator reaches its parent', async () => {
    const release = orchestration('Release');
    const sub = orchestration('Release notes', release.id);
    const { sends, send } = recorder();
    const result = await notifyOrchestrator({ child: sub, reason: 'input-required', message: 'Which tag?', send });
    expect(result.ok).toBe(true);
    expect(sends[0]!.id).toBe(release.id);
  });

  it('a sub-orchestrator continued after a quota limit still wakes its parent', async () => {
    const release = orchestration('Release');
    const sub = orchestration('Release notes', release.id);
    const next = { ...orchestration('Release notes', sub.id), quotaContinuedFromId: sub.id };
    writeThread(next);
    writeThread({ ...sub, status: 'archived', quotaContinuationIds: [next.id] });
    const { sends, send } = recorder();
    expect(notifyParentOfChildHalt(next, 'error', send)).toBe(true);
    const asked = await notifyOrchestrator({ child: next, reason: 'input-required', message: 'Which tag?', send });
    expect(asked.ok).toBe(true);
    expect(sends.map((s) => s.id)).toEqual([release.id, release.id]);
  });

  it('desktop Stop on a worktree chat does not wake its orchestrator', () => {
    const release = orchestration('Release');
    const ws = workspace(release.id);
    const orch = new Orchestrator();
    const send = vi.spyOn(orch, 'send');
    const internal = orch as unknown as {
      activeTurns: Map<string, { pid: number; kill: () => void; done: Promise<unknown> }>;
    };
    internal.activeTurns.set(ws.id, {
      pid: 1,
      kill: () => undefined,
      done: Promise.resolve({ exitCode: 143, sessionId: null, assistantText: '', parts: [], usage: null }),
    });
    orch.stop(ws.id, { clearQueue: false, notifyParent: false });
    expect(send).not.toHaveBeenCalled();
  });
});
