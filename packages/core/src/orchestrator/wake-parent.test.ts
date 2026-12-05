import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyThread, readThread, updateThread, writeThread } from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import type { Thread } from '../types/thread.js';
import { Orchestrator } from './orchestrator.js';
import { childHaltNotice, notifyParentOfChildHalt, resetChildHaltNotifications } from './child-halt.js';
import { notifyOrchestrator, resetNotifyOrchestratorForTests } from './notify-orchestrator.js';
import { createQuotaFailoverChat } from './quota-failover.js';
import { resolveWakeTarget, shouldWakeParent } from './wake-parent.js';

/**
 * Who wakes whom. The Chief of Staff is a front desk: orchestrators under it
 * never wake it. Workspaces wake their nearest orchestrator (the Chief of
 * Staff included, when it opened them). A person's Stop wakes no one.
 */
describe('shouldWakeParent', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-wake-parent-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    resetChildHaltNotifications();
    resetNotifyOrchestratorForTests();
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

  function workspace(parentId: string, title = 'Fix panel'): Thread {
    mkdirSync(join(dataDir, 'wt'), { recursive: true });
    const child = createEmptyThread({
      title,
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

  /** Chief of Staff plus an orchestrator created from the UI (parented under it). */
  function seed() {
    const root = orchestration('Chief of Staff', { rootOrchestrator: true });
    const release = orchestration('Release', { parentThreadId: root.id });
    return { root, release };
  }

  function recorder() {
    const sends: Array<{ id: string; prompt: string }> = [];
    const send = async (id: string, prompt: string) => {
      sends.push({ id, prompt });
    };
    return { sends, send };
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

  describe('orchestrator under the Chief of Staff → never wakes it', () => {
    it('error', () => {
      const { release } = seed();
      const { sends, send } = recorder();
      expect(notifyParentOfChildHalt(release, 'error', send)).toBe(false);
      expect(sends).toHaveLength(0);
    });

    it('crash (agent process died)', () => {
      const { release } = seed();
      const { sends, send } = recorder();
      expect(notifyParentOfChildHalt(release, 'stopped', send, { crashed: true })).toBe(false);
      expect(sends).toHaveLength(0);
    });

    it('Stop, even from a stop path that forgot notifyParent', () => {
      const { release } = seed();
      const orch = new Orchestrator();
      const send = vi.spyOn(orch, 'send');
      liveTurn(orch, release.id);
      orch.stop(release.id);
      expect(send).not.toHaveBeenCalled();
      expect(readThread(release.id)?.status).toBe('stopped');
    });

    it('ask_user (input-required) and notify_orchestrator (blocked)', async () => {
      const { release } = seed();
      const send = vi.fn().mockResolvedValue(undefined);
      for (const reason of ['input-required', 'blocked'] as const) {
        const result = await notifyOrchestrator({ child: release, reason, message: 'Which branch?', send });
        expect(result.ok).toBe(false);
      }
      expect(send).not.toHaveBeenCalled();
    });

    it('holds for every chat in the Chief of Staff quota chain (forward links)', () => {
      const root = orchestration('Chief of Staff', { rootOrchestrator: true });
      const second = createQuotaFailoverChat(readThread(root.id)!, 'codex', 'usage limit');
      const third = createQuotaFailoverChat(readThread(second.id)!, 'claude', 'usage limit');
      expect(readThread(root.id)?.quotaContinuationIds).toEqual([second.id]);
      for (const parent of [root, second, third]) {
        const release = orchestration('Release', { parentThreadId: parent.id });
        const target = resolveWakeTarget(release, readThread);
        expect(target).toMatchObject({ ok: false, reason: 'front-desk' });
        expect(!target.ok && target.reason === 'front-desk' && target.orchestrator.id).toBe(third.id);
        expect(notifyParentOfChildHalt(release, 'error', recorder().send)).toBe(false);
      }
      // Archived original: the chain still resolves to the live tip, still front desk.
      updateThread(root.id, { status: 'archived' });
      const late = orchestration('Late', { parentThreadId: root.id });
      expect(shouldWakeParent(late, readThread)).toBe(false);
      // A workspace parented to the archived original wakes the live tip.
      const ws = workspace(root.id);
      const target = resolveWakeTarget(ws, readThread);
      expect(target.ok && target.orchestrator.id).toBe(third.id);
    });
  });

  it('a workspace the Chief of Staff opened itself still wakes it on error', () => {
    const { root } = seed();
    const ws = workspace(root.id);
    const { sends, send } = recorder();
    expect(notifyParentOfChildHalt(ws, 'error', send)).toBe(true);
    expect(sends[0]!.id).toBe(root.id);
    expect(sends[0]!.prompt).toContain('child worktree');
  });

  it('a workspace the Chief of Staff opened itself still wakes it on ask_user', async () => {
    const { root } = seed();
    const ws = workspace(root.id);
    const send = vi.fn().mockResolvedValue(undefined);
    const result = await notifyOrchestrator({ child: ws, reason: 'input-required', message: 'Which branch?', send });
    expect(result).toMatchObject({ ok: true, parentThreadId: root.id });
    expect(send).toHaveBeenCalledOnce();
  });

  it('a worktree child that errors wakes its own orchestrator, as before', () => {
    const { release } = seed();
    const ws = workspace(release.id);
    const { sends, send } = recorder();
    expect(notifyParentOfChildHalt(ws, 'error', send)).toBe(true);
    expect(sends[0]!.id).toBe(release.id);
  });

  it('a sub-orchestrator still wakes a non-root orchestrator on error, as "child orchestrator"', () => {
    const { release } = seed();
    const sub = orchestration('Release notes', { parentThreadId: release.id });
    const { sends, send } = recorder();
    expect(notifyParentOfChildHalt(sub, 'error', send)).toBe(true);
    expect(sends[0]!.id).toBe(release.id);
    expect(sends[0]!.prompt).toContain('child orchestrator');
    expect(childHaltNotice(workspace(release.id), 'error')).toContain('child worktree');
  });

  it('a person stopping a sub-orchestrator does not wake its parent; a crash does', () => {
    const { release } = seed();
    const sub = orchestration('Release notes', { parentThreadId: release.id });
    const { sends, send } = recorder();
    expect(notifyParentOfChildHalt(sub, 'stopped', send)).toBe(false);
    expect(notifyParentOfChildHalt(sub, 'stopped', send, { crashed: true })).toBe(true);
    expect(sends).toHaveLength(1);
  });

  it('desktop Stop on a worktree chat does not wake its orchestrator', () => {
    const { release } = seed();
    const ws = workspace(release.id);
    const orch = new Orchestrator();
    const send = vi.spyOn(orch, 'send');
    liveTurn(orch, ws.id);
    orch.stop(ws.id, { clearQueue: false, notifyParent: false });
    expect(send).not.toHaveBeenCalled();
  });
});
