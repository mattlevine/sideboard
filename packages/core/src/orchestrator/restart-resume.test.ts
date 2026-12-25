import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEmptyThread,
  readThread,
  setStatus,
  updateThread,
  writeThread,
} from '../store/thread-store.js';
import { writeCrashStop, writeStoppedStatus } from './stop-reason.js';
import { buildQueuedWake } from './queued-wake.js';
import { isPidAlive, Orchestrator } from './orchestrator.js';
import {
  recordRestartResume,
  RESTART_CONTINUE_PROMPT,
  RESTART_RESUME_MAX_AGE_MS,
  restartPromptDetail,
  resumeAfterRestart,
  workingChats,
} from './restart-resume.js';
import type { Thread, ThreadStatus } from '../types/thread.js';

describe('restart resume', () => {
  let dataDir: string;
  /** Turns the relaunched app started, as [chat id, prompt]. No agent is spawned. */
  let turns: [string, string][];

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-restart-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    turns = [];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(dataDir, { recursive: true, force: true });
  });

  function seed(name: string, status: ThreadStatus, patch: Partial<Thread> = {}): Thread {
    const worktreePath = join(dataDir, `wt-${name}`);
    mkdirSync(worktreePath, { recursive: true });
    const thread = {
      ...createEmptyThread({
        title: name,
        sourceType: 'branch',
        sourceRef: 'main',
        branchName: `thread/${name}`,
        worktreePath,
        repoPath: join(dataDir, 'repo'),
        agent: 'claude',
        status,
      }),
      ...patch,
    };
    writeThread(thread);
    return thread;
  }

  function launch(): Orchestrator {
    const orch = new Orchestrator();
    vi.spyOn(
      orch as unknown as { runTurn: (id: string, prompt: string) => Promise<void> },
      'runTurn',
    ).mockImplementation(async (id, prompt) => {
      turns.push([id, prompt]);
      setStatus(id, 'idle');
    });
    return orch;
  }

  /** What desktop main does on startup. */
  async function relaunch(now?: number): Promise<string[]> {
    const orch = launch();
    await orch.reconcile(undefined, { reclaimStaleTurns: true });
    return resumeAfterRestart(orch, now);
  }

  const settle = () => new Promise((r) => setTimeout(r, 100));

  it('sends a running chat one continue after relaunch, and none on the launch after', async () => {
    const chat = seed('live', 'running');
    recordRestartResume(launch());

    expect(await relaunch()).toEqual([chat.id]);
    await vi.waitFor(() => expect(turns).toEqual([[chat.id, RESTART_CONTINUE_PROMPT]]));

    expect(await relaunch()).toEqual([]);
    await settle();
    expect(turns).toHaveLength(1);
    expect(readThread(chat.id)?.queue).toEqual([]);
  });

  it('sends idle and stopped chats nothing', async () => {
    const idle = seed('idle', 'idle');
    const stopped = seed('stopped', 'running');
    writeStoppedStatus(stopped.id, 'Stopped by the user');
    recordRestartResume(launch());

    expect(await relaunch()).toEqual([]);
    await settle();
    expect(turns).toEqual([]);
    expect(readThread(idle.id)?.status).toBe('idle');
    expect(readThread(stopped.id)?.status).toBe('stopped');
  });

  it('sends nothing to a chat stopped or finished between the click and the quit', async () => {
    const stopped = seed('stop-late', 'running');
    const finished = seed('done-late', 'running');
    recordRestartResume(launch());
    writeStoppedStatus(stopped.id, 'Stopped by the user');
    setStatus(finished.id, 'idle');

    expect(await relaunch()).toEqual([]);
    await settle();
    expect(turns).toEqual([]);
  });

  it('sends nothing on a launch with no recorded restart (quit or crash)', async () => {
    const chat = seed('crashed', 'running');

    expect(await relaunch()).toEqual([]);
    await settle();
    expect(turns).toEqual([]);
    expect(readThread(chat.id)?.status).toBe('stopped');
  });

  it('ignores and drops a record from long ago', async () => {
    seed('old', 'running');
    recordRestartResume(launch());

    expect(await relaunch(Date.now() + RESTART_RESUME_MAX_AGE_MS + 1_000)).toEqual([]);
    expect(existsSync(join(dataDir, 'restart-resume.json'))).toBe(false);
    await settle();
    expect(turns).toEqual([]);
  });

  it('sends nothing when a later turn than the recorded one is what died', async () => {
    const chat = seed('later', 'running', { agentPid: 999_999_991 });
    updateThread(chat.id, { updatedAt: new Date().toISOString() });
    recordRestartResume(launch());
    // The install failed, another turn ran, then the person quit.
    updateThread(chat.id, { agentPid: 999_999_992 });
    writeCrashStop(chat.id, 'Process died (agent exited)');

    expect(await relaunch()).toEqual([]);
  });

  it('continues the interrupted turn before the follow-ups that were waiting', async () => {
    const chat = seed('queue', 'running', { queue: ['then do this'] });
    recordRestartResume(launch());

    await relaunch();
    await vi.waitFor(() =>
      expect(turns.map(([, prompt]) => prompt)).toEqual([RESTART_CONTINUE_PROMPT, 'then do this']),
    );
    expect(readThread(chat.id)?.queue).toEqual([]);
  });

  it('still sends one continue when the reclaim has already started a queued wake', async () => {
    const wake = buildQueuedWake(null, [
      { childId: 'kid', label: 'child worktree Kid', kind: 'blocked', text: 'done', at: new Date().toISOString() },
    ]);
    const chat = seed('lead', 'running', { queue: [wake.text], queuedWake: wake });
    recordRestartResume(launch());
    const orch = launch();
    // Turns stay running, as real ones do, until the next is recorded.
    vi.spyOn(
      orch as unknown as { runTurn: (id: string, prompt: string) => Promise<void> },
      'runTurn',
    ).mockImplementation(async (id, prompt) => {
      turns.push([id, prompt]);
      setStatus(id, 'running');
      await settle();
      setStatus(id, 'idle');
    });

    await orch.reconcile(undefined, { reclaimStaleTurns: true });
    expect(await resumeAfterRestart(orch)).toEqual([chat.id]);
    await vi.waitFor(() => expect(readThread(chat.id)?.queue).toEqual([]));
    await settle();
    await settle();
    expect(turns.filter(([, prompt]) => prompt === RESTART_CONTINUE_PROMPT)).toHaveLength(1);
    expect(turns).toHaveLength(2);
  });

  it('ends an agent process that outlived the app, then continues once', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    try {
      const chat = seed('orphan', 'running', { agentPid: child.pid! });
      recordRestartResume(launch());

      expect(await relaunch()).toEqual([chat.id]);
      expect(readThread(chat.id)?.status).toBe('queued');
      await vi.waitFor(() => expect(turns).toEqual([[chat.id, RESTART_CONTINUE_PROMPT]]), {
        timeout: 8_000,
      });
      expect(isPidAlive(child.pid!)).toBe(false);
    } finally {
      child.kill('SIGKILL');
    }
  }, 15_000);

  it('counts the chats with a turn running for the restart prompt', () => {
    seed('a', 'running');
    seed('b', 'running');
    seed('c', 'idle');
    seed('d', 'queued', { queue: ['later'] });

    expect(workingChats(launch())).toHaveLength(2);
    expect(restartPromptDetail(0)).toBe('Restart now to apply the update.');
    expect(restartPromptDetail(1)).toBe(
      'Restart now to apply the update.\n\n1 agent is working and will carry on after the restart.',
    );
    expect(restartPromptDetail(2)).toBe(
      'Restart now to apply the update.\n\n2 agents are working and will carry on after the restart.',
    );
  });
});
