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
import { latestPendingPlanQuestions } from '../plan/ask-user.js';
import { isPidAlive, Orchestrator } from './orchestrator.js';
import {
  queueRestartResume,
  recordRestartResume,
  RESTART_CONTINUE_PROMPT,
  RESTART_RESUME_MAX_AGE_MS,
  restartPromptDetail,
  workingChats,
} from './restart-resume.js';
import type { Thread, ThreadAttachment, ThreadStatus } from '../types/thread.js';

/** Holds a turn in preparation: compaction runs after the queue take and before the transcript. */
const preparing = vi.hoisted(() => ({ hang: false, reached: 0 }));
vi.mock('../composer/context-compact.js', async (original) => {
  const real = await original<typeof import('../composer/context-compact.js')>();
  return {
    ...real,
    maybeCompactContext: async (...args: Parameters<typeof real.maybeCompactContext>) => {
      if (!preparing.hang) return real.maybeCompactContext(...args);
      preparing.reached += 1;
      return new Promise<never>(() => {});
    },
  };
});

type Internals = {
  runTurn: (id: string, prompt: string) => Promise<void>;
  spawnTurn: (thread: Thread, input: { prompt: string }) => Promise<unknown>;
  activeTurns: Map<string, unknown>;
};
const internals = (orch: Orchestrator) => orch as unknown as Internals;

describe('restart resume', () => {
  let dataDir: string;
  /** Turns the relaunched app started, as [chat id, prompt]. No agent is spawned. */
  let turns: [string, string][];

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sideboard-restart-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dataDir);
    turns = [];
    preparing.hang = false;
    preparing.reached = 0;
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
    vi.spyOn(internals(orch), 'runTurn').mockImplementation(async (id, prompt) => {
      turns.push([id, prompt]);
      setStatus(id, 'idle');
    });
    return orch;
  }

  /** The app before the restart, with a turn of each of these chats in its process. */
  function before(...chats: Thread[]): Orchestrator {
    const orch = launch();
    for (const chat of chats) internals(orch).activeTurns.set(chat.id, {});
    return orch;
  }

  /** What desktop main does on startup. */
  async function relaunch(now?: number, orch = launch()): Promise<string[]> {
    const resumed = await queueRestartResume(orch, now);
    await orch.reconcile(undefined, { reclaimStaleTurns: true });
    return resumed;
  }

  const settle = () => new Promise((r) => setTimeout(r, 100));
  const prompts = () => turns.map(([, prompt]) => prompt);

  function sleeper() {
    return spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  }

  it('sends a running chat one continue after relaunch, and none on the launch after', async () => {
    const chat = seed('live', 'running');
    recordRestartResume(before(chat));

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
    recordRestartResume(before(idle, stopped));

    expect(await relaunch()).toEqual([]);
    await settle();
    expect(turns).toEqual([]);
    expect(readThread(idle.id)?.status).toBe('idle');
    expect(readThread(stopped.id)?.status).toBe('stopped');
  });

  it('sends nothing to a chat stopped or finished between the click and the quit', async () => {
    const stopped = seed('stop-late', 'running');
    const finished = seed('done-late', 'running');
    recordRestartResume(before(stopped, finished));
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
    const chat = seed('old', 'running');
    recordRestartResume(before(chat));

    expect(await relaunch(Date.now() + RESTART_RESUME_MAX_AGE_MS + 1_000)).toEqual([]);
    expect(existsSync(join(dataDir, 'restart-resume.json'))).toBe(false);
    await settle();
    expect(turns).toEqual([]);
  });

  it('sends nothing when a later turn than the recorded one is what died', async () => {
    const chat = seed('later', 'running', { agentPid: 999_999_991 });
    recordRestartResume(before(chat));
    // The install failed, another turn ran, then the person quit.
    updateThread(chat.id, { agentPid: 999_999_992 });
    writeCrashStop(chat.id, 'Process died (agent exited)');

    expect(await relaunch()).toEqual([]);
  });

  it('leaves a newer live turn alone', async () => {
    const child = sleeper();
    try {
      const chat = seed('newer', 'running', { agentPid: 999_999_991 });
      recordRestartResume(before(chat));
      updateThread(chat.id, { agentPid: child.pid! }); // a turn started while the app was closed

      expect(await relaunch()).toEqual([]);
      await new Promise((r) => setTimeout(r, 3_500)); // past the drain's wait before SIGKILL
      expect(isPidAlive(child.pid!)).toBe(true);
      expect(readThread(chat.id)).toMatchObject({ status: 'running', queue: [] });
    } finally {
      child.kill('SIGKILL');
    }
  }, 10_000);

  it('sends nothing to a chat that was asked something after the click', async () => {
    const chat = seed('asked', 'running');
    recordRestartResume(before(chat));
    const ts = new Date(Date.now() + 1_000).toISOString();
    updateThread(chat.id, { messages: [{ role: 'user', text: 'something newer', ts }] });

    expect(await relaunch()).toEqual([]);
  });

  it('leaves a turn another process runs out of the record', async () => {
    seed('elsewhere', 'running', { agentPid: process.pid });
    recordRestartResume(before());

    expect(existsSync(join(dataDir, 'restart-resume.json'))).toBe(false);
  });

  it('runs the continue, then the follow-up, then the child wake', async () => {
    const wake = buildQueuedWake(null, [
      { childId: 'kid', label: 'child worktree Kid', kind: 'blocked', text: 'news', at: new Date().toISOString() },
    ]);
    const chat = seed('lead', 'running', { queue: ['then do this', wake.text], queuedWake: wake });
    recordRestartResume(before(chat));

    await relaunch();
    await vi.waitFor(() => expect(turns).toHaveLength(3));
    expect(prompts().slice(0, 2)).toEqual([RESTART_CONTINUE_PROMPT, 'then do this']);
    expect(prompts()[2]).toContain('news');
    expect(readThread(chat.id)?.queue).toEqual([]);
  });

  it('adopts every queue on an ordinary launch', async () => {
    const queued = seed('queued', 'queued', { queue: ['later'] });
    const wake = buildQueuedWake(null, [
      { childId: 'kid', label: 'child worktree Kid', kind: 'blocked', text: 'news', at: new Date().toISOString() },
    ]);
    const lead = seed('lead', 'running', { queue: [wake.text], queuedWake: wake });

    expect(await relaunch()).toEqual([]);
    await vi.waitFor(() => expect(turns).toHaveLength(2));
    expect(turns.map(([id]) => id).sort()).toEqual([queued.id, lead.id].sort());
  });

  describe('a turn that has asked the person', () => {
    const asked = () => ({
      source: 'ask_user' as const,
      reason: 'Which database?',
      at: new Date().toISOString(),
      questionSignature: 'db',
      questions: [{ question: 'Which database?', options: [{ label: 'SQLite' }] }],
    });
    /** What the composer, and a phone answer relayed to this Mac, look for. */
    const pending = (id: string) => {
      const t = readThread(id)!;
      return latestPendingPlanQuestions({
        messages: t.messages,
        agentBlock: t.agentBlock,
        status: t.status,
        userReplied: t.queue.length > 0,
      });
    };

    it.each(['before', 'after'] as const)(
      'is left waiting for the answer when it asked %s the click',
      async (when) => {
        const chat = seed(`asking-${when}`, 'running');
        if (when === 'before') updateThread(chat.id, { agentBlock: asked() });
        const old = before(chat);
        expect(workingChats(old)).toHaveLength(when === 'before' ? 0 : 1);
        recordRestartResume(old);
        if (when === 'after') updateThread(chat.id, { agentBlock: asked() });

        expect(await relaunch()).toEqual([]);
        await settle();
        expect(turns).toEqual([]);
        expect(pending(chat.id)).not.toBeNull();
      },
    );
  });

  describe('a turn whose agent had not started', () => {
    const file: ThreadAttachment = { id: 'a1', name: 'notes.txt', kind: 'file', content: 'the notes' };
    const ask = 'Fix the login bug';
    const userBubbles = (id: string) => readThread(id)!.messages.filter((m) => m.role === 'user');

    /** A real turn in the old app, held in preparation or at the agent spawn. */
    async function held(at: 'preparation' | 'spawn') {
      const chat = seed(`held-${at}`, 'idle', {
        agentBlock: { source: 'ask_user', reason: 'Which bug?', at: new Date().toISOString() },
      });
      const old = new Orchestrator();
      const spawned = vi
        .spyOn(internals(old), 'spawnTurn')
        .mockImplementation(() => new Promise(() => {}));
      preparing.hang = at === 'preparation';
      await old.send(chat.id, ask, { attachments: [file] });
      await vi.waitFor(() => expect(preparing.reached + spawned.mock.calls.length).toBe(1), {
        timeout: 8_000,
      });
      preparing.hang = false;
      return { chat, old };
    }

    /** Relaunch with the real turn runner. Returns what each agent was started with. */
    async function relaunchReal(): Promise<string[]> {
      const sent: string[] = [];
      const orch = new Orchestrator();
      vi.spyOn(internals(orch), 'spawnTurn').mockImplementation(async (_thread, input) => {
        sent.push(input.prompt);
        return {
          kill() {},
          done: Promise.resolve({ assistantText: 'ok', parts: [], exitCode: 0, sessionId: null }),
        };
      });
      await relaunch(undefined, orch);
      await vi.waitFor(() => expect(sent).toHaveLength(1), { timeout: 8_000 });
      return sent;
    }

    it.each(['preparation', 'spawn'] as const)(
      'runs the request and its files again after a restart during %s',
      async (at) => {
        const { chat, old } = await held(at);
        expect(userBubbles(chat.id)).toHaveLength(at === 'spawn' ? 1 : 0);
        recordRestartResume(old);

        const [prompt] = await relaunchReal();
        expect(prompt).toContain(ask);
        expect(prompt).toContain('the notes');
        expect(userBubbles(chat.id)).toEqual([
          expect.objectContaining({ text: ask, attachments: [file] }),
        ]);
        await vi.waitFor(() => expect(readThread(chat.id)?.status).toBe('idle'));
      },
      20_000,
    );

    it('only continues when the agent started between the click and the quit', async () => {
      const { chat, old } = await held('spawn');
      recordRestartResume(old);
      updateThread(chat.id, { agentPid: 999_999_993 });

      const [prompt] = await relaunchReal();
      expect(prompt).toContain(RESTART_CONTINUE_PROMPT);
      expect(userBubbles(chat.id).map((m) => m.origin)).toEqual([undefined, 'continue']);
    }, 20_000);
  });

  it('ends an agent process that outlived the app, then continues once', async () => {
    const child = sleeper();
    try {
      const chat = seed('orphan', 'running', { agentPid: child.pid! });
      recordRestartResume(before(chat));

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

  it('counts the chats with a turn in this process for the restart prompt', () => {
    const a = seed('a', 'running');
    const b = seed('b', 'running');
    seed('elsewhere', 'running');
    seed('c', 'idle');
    seed('d', 'queued', { queue: ['later'] });

    expect(workingChats(before(a, b))).toHaveLength(2);
    expect(restartPromptDetail(0)).toBe('Restart now to apply the update.');
    expect(restartPromptDetail(1)).toBe(
      'Restart now to apply the update.\n\n1 agent is working and will carry on after the restart.',
    );
    expect(restartPromptDetail(2)).toBe(
      'Restart now to apply the update.\n\n2 agents are working and will carry on after the restart.',
    );
  });
});
