import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createEmptyThread, readThread, updateThread, writeThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import {
  childHaltNotice,
  forgetChildHalt,
  isIncompleteChildStatus,
  notifyParentOfChildHalt,
  resetChildHaltNotifications,
  shouldNotifyParentAfterTurnError,
  shouldNotifyParentOfChildHalt,
} from './child-halt.js';

describe('child halt notice', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-child-halt-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    resetChildHaltNotifications();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it('skips parent notify when quota failover or crash-continue already handled the turn', () => {
    expect(
      shouldNotifyParentAfterTurnError({
        quotaFailoverHandled: true,
        crashContinued: false,
      }),
    ).toBe(false);
    expect(
      shouldNotifyParentAfterTurnError({
        quotaFailoverHandled: false,
        crashContinued: true,
      }),
    ).toBe(false);
    expect(
      shouldNotifyParentAfterTurnError({
        quotaFailoverHandled: false,
        crashContinued: false,
      }),
    ).toBe(true);
  });

  it('treats stopped/error/broken as incomplete', () => {
    expect(isIncompleteChildStatus('stopped')).toBe(true);
    expect(isIncompleteChildStatus('error')).toBe(true);
    expect(isIncompleteChildStatus('broken')).toBe(true);
    expect(isIncompleteChildStatus('idle')).toBe(false);
    expect(isIncompleteChildStatus('running')).toBe(false);
  });

  it('notifies an orchestration parent once per child status', async () => {
    const parent = createEmptyThread({
      title: 'San Carlos',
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
      branchName: 'thread/limon',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'cursor',
      parentThreadId: parent.id,
    });
    child.lastError = 'Process died (agent exited)';
    writeThread(child);

    expect(
      shouldNotifyParentOfChildHalt({
        child,
        status: 'stopped',
      }),
    ).toBe(true);

    const sends: Array<{ id: string; prompt: string }> = [];
    const send = async (id: string, prompt: string) => {
      sends.push({ id, prompt });
    };
    expect(notifyParentOfChildHalt(child, 'stopped', send)).toBe(true);
    expect(notifyParentOfChildHalt(child, 'stopped', send)).toBe(false);
    expect(sends).toHaveLength(1);
    expect(sends[0]!.id).toBe(parent.id);
    expect(sends[0]!.prompt).toContain('sideboard://chat/');
    expect(sends[0]!.prompt).toContain('stopped before finishing');
    expect(sends[0]!.prompt).toContain('Process died');
    expect(sends[0]!.prompt).not.toContain('(via ');
    // The child's turn ended: its next failure is news again.
    forgetChildHalt(child.id);
    expect(notifyParentOfChildHalt(child, 'stopped', send)).toBe(true);
    expect(sends).toHaveLength(2);
  });

  it('skips a worktree parent with no orchestration ancestor, and missing parentThreadId', () => {
    const worktreeParent = createEmptyThread({
      title: 'Not orch',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/x',
      worktreePath: join(dataDir, 'p'),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
    });
    writeThread(worktreeParent);
    const child = createEmptyThread({
      title: 'Kid',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/y',
      worktreePath: join(dataDir, 'c'),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
      parentThreadId: worktreeParent.id,
    });
    expect(
      shouldNotifyParentOfChildHalt({
        child,
        status: 'stopped',
      }),
    ).toBe(false);
    expect(
      shouldNotifyParentOfChildHalt({
        child: { ...child, parentThreadId: null },
        status: 'stopped',
      }),
    ).toBe(false);
  });

  describe('orchestration ancestor walk', () => {
    function orch(title = 'Fleet'): Thread {
      const t = createEmptyThread({
        title,
        sourceType: 'orchestration',
        sourceRef: 'Coordinate',
        branchName: 'global',
        worktreePath: join(dataDir, 'global'),
        repoPath: GLOBAL_WORKSPACE_ID,
        agent: 'claude',
      });
      writeThread(t);
      return t;
    }
    function wt(title: string, parentThreadId: string | null): Thread {
      const t = createEmptyThread({
        title,
        sourceType: 'branch',
        sourceRef: 'main',
        branchName: `thread/${title}`,
        worktreePath: join(dataDir, title),
        repoPath: join(dataDir, 'repo'),
        agent: 'claude',
        parentThreadId,
      });
      writeThread(t);
      return t;
    }
    function halt(child: Thread) {
      const sends: Array<{ id: string; prompt: string }> = [];
      const fired = notifyParentOfChildHalt(child, 'error', async (id, prompt) => {
        sends.push({ id, prompt });
      });
      return { fired, sends };
    }

    it('wakes the orchestration grandparent of a fork whose parent is a worktree chat', () => {
      const fleet = orch();
      const parent = wt('parent', fleet.id);
      const fork = wt('fork', parent.id);
      const { fired, sends } = halt(fork);
      expect(fired).toBe(true);
      expect(sends.map((s) => s.id)).toEqual([fleet.id]);
      expect(sends[0]!.prompt).toContain(`[fork](sideboard://chat/${fork.id})`);
      expect(sends[0]!.prompt).toContain(`(via [parent](sideboard://chat/${parent.id}))`);
    });

    it('walks through an archived worktree parent', () => {
      const fleet = orch();
      const parent = updateThread(wt('parent', fleet.id).id, { status: 'archived' });
      const { fired, sends } = halt(wt('fork', parent.id));
      expect(fired).toBe(true);
      expect(sends[0]!.id).toBe(fleet.id);
    });

    it('does not wake an archived orchestration ancestor', () => {
      const fleet = orch();
      updateThread(fleet.id, { status: 'archived' });
      expect(halt(wt('fork', wt('parent', fleet.id).id)).fired).toBe(false);
      expect(halt(wt('direct', fleet.id)).fired).toBe(false);
    });

    it('stops on a parent-link cycle without waking anyone', () => {
      const a = wt('a', null);
      const b = wt('b', a.id);
      // updateThread refuses a cycle now; write one directly (data from before the guard).
      const looped = { ...readThread(a.id)!, parentThreadId: b.id };
      writeThread(looped);
      expect(halt(looped).fired).toBe(false);
      expect(halt(wt('c', b.id)).fired).toBe(false);
    });

    it('wakes the live quota continuation tip instead of the chat that hit its quota', () => {
      const fleet = orch('Fleet');
      const next = updateThread(orch('Fleet (cont)').id, {
        parentThreadId: fleet.id,
        quotaContinuedFromId: fleet.id,
      });
      const tip = updateThread(orch('Fleet (cont 2)').id, {
        parentThreadId: next.id,
        quotaContinuedFromId: next.id,
      });
      updateThread(fleet.id, { quotaContinuationIds: [next.id] });
      updateThread(next.id, { quotaContinuationIds: [tip.id] });
      const { sends } = halt(wt('fork', wt('parent', fleet.id).id));
      expect(sends.map((s) => s.id)).toEqual([tip.id]);
      // The continuation's own halt must not wake itself.
      expect(halt(tip).fired).toBe(false);
    });

    it('ignores an archived continuation', () => {
      const fleet = orch('Fleet');
      const cont = updateThread(orch('Fleet (cont)').id, {
        parentThreadId: fleet.id,
        quotaContinuedFromId: fleet.id,
        status: 'archived',
      });
      updateThread(fleet.id, { quotaContinuationIds: [cont.id] });
      const { sends } = halt(wt('direct', fleet.id));
      expect(sends.map((s) => s.id)).toEqual([fleet.id]);
    });
  });

  it('formats a resume hint', () => {
    const child = createEmptyThread({
      title: 'Fix panel',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/limon',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'cursor',
    });
    expect(childHaltNotice(child, 'stopped')).toMatch(/send_to_chat/);
  });
});
