import { updateAdvancedSettings } from '../store/app-settings.js';
import { noteTurnLiveEvent } from '../store/turn-live.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEmptyThread,
  readThread,
  writeThread,
} from '../store/thread-store.js';
import { GLOBAL_WORKSPACE_ID } from '../store/global-workspace.js';
import { Orchestrator } from './orchestrator.js';
import { resetChildHaltNotifications } from './child-halt.js';

describe('Orchestrator.stop force-stop', () => {
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-stop-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    resetChildHaltNotifications();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function seedThread(queue: string[] = ['next-prompt', 'another']) {
    const thread = createEmptyThread({
      title: 'Test',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/test',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'claude',
      queue,
      status: 'queued',
    });
    writeThread(thread);
    return thread;
  }

  it('clears the prompt queue by default (force-stop)', () => {
    const thread = seedThread();
    const orch = new Orchestrator();
    const stopped = orch.stop(thread.id);
    expect(stopped.status).toBe('stopped');
    expect(stopped.queue).toEqual([]);
    expect(stopped.lastError).toBe('Stopped (queue cleared)');
    expect(readThread(thread.id)?.queue).toEqual([]);
  });

  it('records why the turn stopped', () => {
    const thread = seedThread(['keep-me']);
    const orch = new Orchestrator();
    expect(orch.stop(thread.id, { clearQueue: false }).lastError).toBe('Stopped by the user');
    expect(orch.stop(thread.id, { clearQueue: false, continueQueue: true }).lastError).toBe(
      'Stopped to send the next prompt',
    );
    expect(orch.stop(thread.id, { reason: 'context limit' }).lastError).toBe('context limit');
    expect(readThread(thread.id)?.lastError).toBe('context limit');
  });

  it('preserves the queue when clearQueue is false', () => {
    const thread = seedThread(['keep-me']);
    const orch = new Orchestrator();
    const stopped = orch.stop(thread.id, { clearQueue: false });
    expect(stopped.status).toBe('stopped');
    expect(stopped.queue).toEqual(['keep-me']);
  });

  it('halts drain when preserving the queue so the next prompt does not auto-start', async () => {
    const thread = seedThread(['next-prompt']);
    const orch = new Orchestrator();
    const internal = orch as unknown as {
      haltDrain: Set<string>;
      draining: Set<string>;
      activeTurns: Map<string, { pid: number; kill: () => void; done: Promise<unknown> }>;
      startingTurns: Set<string>;
      drainQueue: (id: string) => Promise<void>;
    };

    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
    internal.activeTurns.set(thread.id, {
      pid: 1,
      kill: () => resolveDone(),
      done: done.then(() => ({
        exitCode: 143,
        sessionId: null,
        assistantText: '',
        parts: [],
        usage: null,
      })),
    });
    internal.startingTurns.add(thread.id);
    internal.draining.add(thread.id);

    orch.stop(thread.id, { clearQueue: false });
    expect(internal.haltDrain.has(thread.id)).toBe(true);
    expect(readThread(thread.id)?.queue).toEqual(['next-prompt']);

    // Simulate drain loop checking halt after the turn unwinds.
    internal.activeTurns.delete(thread.id);
    internal.startingTurns.delete(thread.id);
    internal.draining.delete(thread.id);
    await internal.drainQueue(thread.id);
    expect(readThread(thread.id)?.queue).toEqual(['next-prompt']);
    expect(readThread(thread.id)?.status).toBe('stopped');
  });

  it('continues the queue when continueQueue is true (Send now)', () => {
    const thread = seedThread(['keep-me']);
    const orch = new Orchestrator();
    const internal = orch as unknown as { haltDrain: Set<string> };
    internal.haltDrain.add(thread.id);
    orch.stop(thread.id, { clearQueue: false, continueQueue: true });
    expect(internal.haltDrain.has(thread.id)).toBe(false);
    expect(readThread(thread.id)?.queue).toEqual(['keep-me']);
  });

  it('marks stoppedTurns and kills the in-flight handle', () => {
    const thread = seedThread(['queued-after']);
    const orch = new Orchestrator();
    const kill = vi.fn();
    let resolveDone!: (value: {
      exitCode: number | null;
      sessionId: string | null;
      assistantText: string;
      parts: [];
      usage: null;
    }) => void;
    const done = new Promise<{
      exitCode: number | null;
      sessionId: string | null;
      assistantText: string;
      parts: [];
      usage: null;
    }>((resolve) => {
      resolveDone = resolve;
    });
    // Private fields — compile-time only; used to simulate an in-flight turn.
    const internal = orch as unknown as {
      activeTurns: Map<string, { pid: number; kill: () => void; done: typeof done }>;
      startingTurns: Set<string>;
      stoppedTurns: Set<string>;
    };
    internal.activeTurns.set(thread.id, {
      pid: 42,
      kill: () => {
        kill();
        resolveDone({
          exitCode: 143,
          sessionId: null,
          assistantText: '',
          parts: [],
          usage: null,
        });
      },
      done,
    });
    internal.startingTurns.add(thread.id);

    const stopped = orch.stop(thread.id);
    expect(kill).toHaveBeenCalledOnce();
    expect(stopped.status).toBe('stopped');
    expect(stopped.queue).toEqual([]);
    expect(internal.stoppedTurns.has(thread.id)).toBe(true);
  });

  function seedOrchChild() {
    mkdirSync(join(dataDir, 'global'), { recursive: true });
    mkdirSync(join(dataDir, 'wt'), { recursive: true });
    const parent = createEmptyThread({
      title: 'San Lorenzo',
      sourceType: 'orchestration',
      sourceRef: 'Coordinate',
      branchName: 'global',
      worktreePath: join(dataDir, 'global'),
      repoPath: GLOBAL_WORKSPACE_ID,
      agent: 'cursor',
    });
    writeThread(parent);
    const child = createEmptyThread({
      title: 'Review PR',
      sourceType: 'branch',
      sourceRef: 'main',
      branchName: 'thread/review',
      worktreePath: join(dataDir, 'wt'),
      repoPath: join(dataDir, 'repo'),
      agent: 'cursor',
      parentThreadId: parent.id,
    });
    writeThread(child);
    return { parent, child };
  }

  it('does not tell the parent that an idle stop was a mid-turn death', async () => {
    const { parent, child } = seedOrchChild();
    const orch = new Orchestrator();
    const send = vi.spyOn(orch, 'send').mockResolvedValue(readThread(parent.id)!);
    orch.stop(child.id);
    expect(send).not.toHaveBeenCalled();
  });

  it('notifies the parent only when a live turn is force-stopped', async () => {
    const { parent, child } = seedOrchChild();
    const orch = new Orchestrator();
    const send = vi.spyOn(orch, 'send').mockResolvedValue(readThread(parent.id)!);
    const internal = orch as unknown as {
      activeTurns: Map<string, { pid: number; kill: () => void; done: Promise<unknown> }>;
    };
    internal.activeTurns.set(child.id, {
      pid: 1,
      kill: () => undefined,
      done: Promise.resolve({
        exitCode: 143,
        sessionId: null,
        assistantText: '',
        parts: [],
        usage: null,
      }),
    });
    orch.stop(child.id);
    expect(send).toHaveBeenCalledOnce();
    expect(String(send.mock.calls[0]?.[1])).toContain('stopped before finishing');
  });

  it('queues the Sideboard child-halt notice on the parent without interrupting it, even when follow-up is steer', async () => {
    writeFileSync(join(dataDir, 'desktop-host.pid'), `${process.pid}\n`);
    const { parent, child } = seedOrchChild();
    const orch = new Orchestrator();
    const parentKill = vi.fn();
    const childKill = vi.fn();
    const internal = orch as unknown as {
      activeTurns: Map<string, { pid: number; kill: () => void; done: Promise<unknown> }>;
      drainQueue: (id: string) => Promise<void>;
    };
    const drainQueue = vi.fn().mockResolvedValue(undefined);
    internal.drainQueue = drainQueue;
    const hang = () => new Promise(() => {});
    internal.activeTurns.set(parent.id, {
      pid: 1,
      kill: parentKill,
      done: hang(),
    });
    internal.activeTurns.set(child.id, {
      pid: 2,
      kill: childKill,
      done: Promise.resolve({
        exitCode: 143,
        sessionId: null,
        assistantText: '',
        parts: [],
        usage: null,
      }),
    });
    const runningParent = readThread(parent.id)!;
    runningParent.status = 'running';
    runningParent.queue = ['later'];
    writeThread(runningParent);
    // The parent's turn has replied: an interrupt used to be safe here. A child notice no longer interrupts.
    noteTurnLiveEvent(parent.id, { type: 'stdout', data: 'Checking the fleet.' });
    updateAdvancedSettings({ followUpBehavior: 'steer' });

    orch.stop(child.id);
    await vi.waitFor(() => {
      expect(readThread(parent.id)!.queue.some((q) => q.includes('stopped before finishing'))).toBe(true);
    });
    const after = readThread(parent.id)!;
    expect(parentKill).not.toHaveBeenCalled();
    // Behind the parent's own queued message, not promoted ahead of it.
    expect(after.queue).toEqual(['later', expect.stringMatching(/^Sideboard:/)]);
    expect(drainQueue).toHaveBeenCalledWith(parent.id);
  });

  it('does not tell the parent when a new message stops the live turn', () => {
    const { child } = seedOrchChild();
    const orch = new Orchestrator();
    const send = vi.spyOn(orch, 'send');
    const internal = orch as unknown as {
      activeTurns: Map<string, { pid: number; kill: () => void; done: Promise<unknown> }>;
    };
    internal.activeTurns.set(child.id, {
      pid: 1,
      kill: () => undefined,
      done: Promise.resolve({
        exitCode: 143,
        sessionId: null,
        assistantText: '',
        parts: [],
        usage: null,
      }),
    });
    orch.stop(child.id, { clearQueue: false, continueQueue: true });
    expect(send).not.toHaveBeenCalled();
    expect(readThread(child.id)?.lastError).toBe('Stopped to send the next prompt');
  });

  it('does not notify the parent when MCP force_stop already owns the interrupt', () => {
    const { child } = seedOrchChild();
    const orch = new Orchestrator();
    const send = vi.spyOn(orch, 'send');
    const internal = orch as unknown as {
      activeTurns: Map<string, { pid: number; kill: () => void; done: Promise<unknown> }>;
    };
    internal.activeTurns.set(child.id, {
      pid: 1,
      kill: () => undefined,
      done: Promise.resolve({
        exitCode: 143,
        sessionId: null,
        assistantText: '',
        parts: [],
        usage: null,
      }),
    });
    orch.stop(child.id, { notifyParent: false });
    expect(send).not.toHaveBeenCalled();
  });

  it('does not sticky-mark when nothing is in flight', () => {
    const thread = seedThread(['a']);
    const orch = new Orchestrator();
    orch.stop(thread.id);
    const internal = orch as unknown as { stoppedTurns: Set<string> };
    expect(internal.stoppedTurns.has(thread.id)).toBe(false);
    expect(readThread(thread.id)?.status).toBe('stopped');
    expect(readThread(thread.id)?.queue).toEqual([]);
  });

  it('emits empty queue_changed when clearing', () => {
    const thread = seedThread(['x']);
    const orch = new Orchestrator();
    const events: Array<{ type: string; queue?: string[] }> = [];
    orch.on((e) => {
      if (e.type === 'queue_changed' || e.type === 'status_changed') {
        events.push(e as { type: string; queue?: string[] });
      }
    });
    orch.stop(thread.id);
    expect(events.some((e) => e.type === 'queue_changed' && e.queue?.length === 0)).toBe(
      true,
    );
    expect(events.some((e) => e.type === 'status_changed')).toBe(true);
  });

  it('does not un-archive a thread when stop runs after archive', async () => {
    const thread = seedThread(['next']);
    const orch = new Orchestrator();
    await orch.archive(thread.id);
    expect(readThread(thread.id)?.status).toBe('archived');
    orch.stop(thread.id);
    expect(readThread(thread.id)?.status).toBe('archived');
  });

  it('SIGTERMs a live agentPid when this process has no turn handle', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
      stdio: 'ignore',
    });
    try {
      const thread = seedThread([]);
      const live = readThread(thread.id)!;
      live.agentPid = child.pid!;
      live.status = 'running';
      writeThread(live);
      const orch = new Orchestrator();
      orch.stop(thread.id, { clearQueue: false });
      await vi.waitFor(() => {
        expect(() => process.kill(child.pid!, 0)).toThrow();
      });
    } finally {
      try {
        child.kill();
      } catch {
        // already dead
      }
    }
  });
});
