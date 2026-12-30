/**
 * A prompt automation that is not switched on for the cloud is recorded when its
 * turn ends, through the real orchestrator. Only the agent process is a stand-in.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent, Thread } from '../types/thread.js';

// Only the desktop host arms timers. These tests are that host.
vi.mock('../store/desktop-host.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/desktop-host.js')>()),
  isThisProcessDesktopHost: () => true,
}));

const spawnAgentTurn = vi.hoisted(() => vi.fn());
vi.mock('../agents/spawn.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../agents/spawn.js')>()),
  spawnAgentTurn,
}));

/** Holds a turn between its transcript message and its process. */
const compose = vi.hoisted(() => ({ hold: null as Promise<void> | null, holding: 0 }));
vi.mock('./turn-compose.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('./turn-compose.js')>();
  return {
    ...real,
    composeLocalTurn: async (...args: Parameters<typeof real.composeLocalTurn>) => {
      if (compose.hold) {
        compose.holding += 1;
        await compose.hold;
      }
      return real.composeLocalTurn(...args);
    },
  };
});

const SENT = '[Scheduled: Tidy notes]\nTidy the notes';
const prev = { data: process.env.SIDEBOARD_APP_DATA, chat: process.env.SIDEBOARD_THREAD_ID };
let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sb-sched-turn-end-'));
  process.env.SIDEBOARD_APP_DATA = dataDir;
  process.env.SIDEBOARD_SECRET_VAULT = 'plain';
  delete process.env.SIDEBOARD_THREAD_ID;
  compose.hold = null;
  compose.holding = 0;
});

afterEach(async () => {
  const runner = await import('./schedule-runner.js');
  runner.clearScheduleTimers();
  if (prev.data === undefined) delete process.env.SIDEBOARD_APP_DATA;
  else process.env.SIDEBOARD_APP_DATA = prev.data;
  if (prev.chat === undefined) delete process.env.SIDEBOARD_THREAD_ID;
  else process.env.SIDEBOARD_THREAD_ID = prev.chat;
  delete process.env.SIDEBOARD_SECRET_VAULT;
  rmSync(dataDir, { recursive: true, force: true });
  vi.resetModules();
});

/** The agent's turns, each ended by the test. A kill ends one, as it does a process. */
function agentTurns() {
  const list: {
    finish: (text?: string, exitCode?: number) => void;
    say: (text: string) => void;
    kill: ReturnType<typeof vi.fn>;
  }[] = [];
  spawnAgentTurn.mockReset();
  spawnAgentTurn.mockImplementation(async (_thread, _input, onEvent: (event: AgentEvent) => void) => {
    let end!: (result: unknown) => void;
    const done = new Promise((resolve) => (end = resolve));
    const finish = (assistantText = 'Tidied.', exitCode = 0) =>
      end({ exitCode, sessionId: 's1', assistantText, parts: [], usage: null });
    const kill = vi.fn(() => finish('', 143));
    list.push({ finish, kill, say: (data) => onEvent({ type: 'stdout', data }) });
    return { pid: 0, kill, done };
  });
  const started = (n: number) => vi.waitFor(() => expect(list).toHaveLength(n), { timeout: 15_000 });
  return { list, started };
}

async function load() {
  const store = await import('../store/schedules.js');
  const threads = await import('../store/thread-store.js');
  const runner = await import('./schedule-runner.js');
  const outcome = await import('./schedule-outcome.js');
  const health = await import('../store/schedule-health.js');
  const { getOrchestrator } = await import('./orchestrator.js');
  return { store, threads, runner, outcome, health, orch: getOrchestrator() };
}

type Loaded = Awaited<ReturnType<typeof load>>;

async function setUp(over: Partial<Parameters<Loaded['store']['createSchedule']>[0]> = {}) {
  const turns = agentTurns();
  const loaded = await load();
  const schedule = loaded.store.createSchedule({
    name: 'Tidy notes',
    prompt: 'Tidy the notes',
    when: { kind: 'every', every: '1h' },
    agent: 'claude',
    createdBy: 'ui',
    ...over,
  });
  const row = () => loaded.store.getSchedule(schedule.id)!;
  /** Newest first. */
  const runs = () => row().runs;
  return { ...loaded, turns, schedule, row, runs, fire: () => loaded.runner.fireSchedule(schedule.id) };
}

function chat(threads: Loaded['threads']): Thread {
  const made = threads.createEmptyThread({
    title: 'Notes',
    sourceType: 'orchestration',
    sourceRef: 'Notes',
    branchName: 'global',
    worktreePath: dataDir,
    repoPath: 'global',
    agent: 'claude',
    status: 'idle',
  });
  threads.writeThread(made);
  return made;
}

/** A setup whose automation continues an existing chat. */
async function bound(followUp: 'steer' | 'queue' = 'steer') {
  const { updateAdvancedSettings } = await import('../store/app-settings.js');
  updateAdvancedSettings({ followUpBehavior: followUp });
  const s = await setUp();
  const target = chat(s.threads);
  s.store.updateSchedule(s.schedule.id, { threadId: target.id });
  const asked = () => s.threads.readThread(target.id)!.messages.filter((m) => m.role === 'user').map((m) => m.text);
  return { ...s, target, asked };
}

const eventually = (assert: () => void) => vi.waitFor(assert, { timeout: 15_000 });
/** Longer than the wait after a turn before its run is judged. */
const judged = () => new Promise((resolve) => setTimeout(resolve, 450));

describe('a prompt automation not switched on for the cloud', { timeout: 40_000 }, () => {
  it('says it is running until its turn ends, asks no cloud, and archives its one-off chat', async () => {
    const { setScheduleGate } = await import('./schedule-gate.js');
    const claim = vi.fn();
    setScheduleGate({ gates: () => false, dueAt: (_id, own) => own, claim });
    const s = await setUp();
    const fired = await s.fire();
    expect(fired.runs[0]!.running).toMatchObject({ pid: process.pid });
    await s.turns.started(1);
    await judged();
    expect(s.runs()[0]!.running).toBeDefined();

    s.turns.list[0]!.finish();
    await eventually(() => expect(s.runs()[0]!.running).toBeUndefined());
    expect(s.runs()[0]!.error).toBeUndefined();
    expect(s.row().lastError).toBeNull();
    await eventually(() => expect(s.threads.readThread(s.runs()[0]!.threadId!)!.status).toBe('archived'));
    expect(claim).not.toHaveBeenCalled();
    setScheduleGate(null);
  });

  it('records a bad sign-in as a failure, and three in a row reach Needs you', async () => {
    const s = await setUp();
    for (let i = 0; i < 3; i += 1) {
      expect(s.health.scheduleNeedsAttention(s.row())).toBe(false);
      await s.fire();
      await s.turns.started(i + 1);
      s.turns.list[i]!.finish('Invalid API key. Please run /login', 1);
      await eventually(() => expect(s.runs()[0]!.running).toBeUndefined());
    }
    expect(s.health.scheduleNeedsAttention(s.row())).toBe(true);
    expect(s.row().lastError).toContain('Invalid API key');
    // A turn that failed never slows the schedule.
    expect(s.runs().every((r) => r.promptSent)).toBe(true);
    expect(s.health.scheduleAutoFireAt(s.row())).toBe(Date.parse(s.row().nextRunAt));

    // A retry still going leaves it in Needs you, with why the last finished one failed.
    await s.fire();
    expect(s.health.scheduleFailureStreak(s.row())).toBe(3);
    expect(s.runs().find((r) => !r.running)!.error).toContain('Invalid API key');
    await s.turns.started(4);
    s.turns.list[3]!.finish();
    await eventually(() => expect(s.health.scheduleNeedsAttention(s.row())).toBe(false));
  });

  it('records a stopped turn as stopped', async () => {
    const s = await setUp();
    await s.fire();
    await s.turns.started(1);
    s.orch.stop(s.runs()[0]!.threadId!, { clearQueue: false });
    await eventually(() => expect(s.runs()[0]!.error).toBe(s.outcome.RUN_STOPPED_ERROR));
  });

  it('records a chat the person archives mid-turn as stopped', async () => {
    const s = await setUp();
    await s.fire();
    await s.turns.started(1);
    await s.orch.archive(s.runs()[0]!.threadId!);
    await eventually(() => expect(s.runs()[0]!.error).toBe(s.outcome.RUN_STOPPED_ERROR));
  });

  it.each([true, false])('counts a turn that archives its own chat (kept chat: %s)', async (keep) => {
    const s = await setUp({ archiveChat: !keep });
    await s.fire();
    await s.turns.started(1);
    const id = s.runs()[0]!.threadId!;
    // `archive_chat` runs in the agent's MCP server, which has the chat's id.
    process.env.SIDEBOARD_THREAD_ID = id;
    await s.orch.archive(id);
    delete process.env.SIDEBOARD_THREAD_ID;
    await eventually(() => expect(s.runs()[0]!.running).toBeUndefined());
    expect(s.runs()[0]!.error).toBeUndefined();
  });

  it('counts one that archived itself from another process and then ended on its own', async () => {
    const s = await setUp();
    await s.fire();
    await s.turns.started(1);
    const id = s.runs()[0]!.threadId!;
    process.env.SIDEBOARD_THREAD_ID = id;
    s.threads.updateThread(id, { status: 'archived' });
    delete process.env.SIDEBOARD_THREAD_ID;
    s.turns.list[0]!.finish();
    await eventually(() => expect(s.runs()[0]!.running).toBeUndefined());
    expect(s.runs()[0]!.error).toBeUndefined();
  });

  it.each([
    ['succeeds', 0],
    ['fails', 1],
  ])('finishes a one-time automation that %s: recorded, off, and its chat archived', async (_name, exitCode) => {
    const s = await setUp({ when: { kind: 'once', at: new Date(Date.now() + 60_000).toISOString() } });
    await s.fire();
    expect(s.row().enabled).toBe(false);
    await s.turns.started(1);
    s.turns.list[0]!.finish(exitCode ? 'Invalid API key. Please run /login' : 'Tidied.', exitCode);
    await eventually(() => expect(s.threads.readThread(s.runs()[0]!.threadId!)!.status).toBe('archived'));
    await judged();
    expect(s.runs()).toHaveLength(1);
    expect(s.runs()[0]!.running).toBeUndefined();
    expect(Boolean(s.runs()[0]!.error)).toBe(exitCode === 1);
    // Off after its one run, so Needs you never lists it, as before.
    expect(s.health.scheduleNeedsAttention(s.row())).toBe(false);
  });

  it('records a failed one-off before archiving it, when no one heard its turn end', async () => {
    const { store, threads, outcome } = await load();
    const { archiveEphemeralAutomationIfReady } = await import('./ephemeral-automation.js');
    const schedule = store.createSchedule({ name: 'Tidy notes', prompt: 'Tidy the notes', when: { kind: 'every', every: '1h' }, createdBy: 'ui' });
    const made = chat(threads);
    threads.updateThread(made.id, {
      ephemeralAutomationId: schedule.id,
      messages: [{ role: 'user', text: SENT, ts: new Date().toISOString() }],
      status: 'error',
      lastError: 'exit 1: sign in again',
    });
    store.recordScheduleRun(schedule.id, {
      lastThreadId: made.id,
      firedAt: new Date(Date.now() - 1000),
      running: { pid: process.pid, sent: SENT },
    });
    await archiveEphemeralAutomationIfReady(made.id, async (id) => threads.updateThread(id, { status: 'archived', lastError: null }));
    outcome.sweepScheduleRuns();
    expect(store.getSchedule(schedule.id)!.runs[0]!.error).toBe('exit 1: sign in again');
  });
});

describe('the timer', { timeout: 40_000 }, () => {
  /** Three fires whose prompt could not be sent. */
  function failToStart(s: Awaited<ReturnType<typeof setUp>>) {
    for (let i = 0; i < 3; i += 1) s.store.recordScheduleRun(s.schedule.id, { lastError: 'cannot queue' });
  }

  it('waits longer after fires that could not start, until a prompt goes in', async () => {
    const s = await setUp();
    const late = () => s.health.scheduleAutoFireAt(s.row())! > Date.parse(s.row().nextRunAt);
    // Longer than the wait, so it is the streak that decides.
    s.store.updateSchedule(s.schedule.id, { when: { kind: 'every', every: '5m' } });
    failToStart(s);
    expect(late()).toBe(true);

    await s.fire();
    // Its prompt is in: a run still going ends that streak, though Needs you keeps the job.
    expect(s.runs()[0]!.running).toBeDefined();
    expect(late()).toBe(false);
    expect(s.health.scheduleNeedsAttention(s.row())).toBe(true);
    await s.turns.started(1);
    s.turns.list[0]!.finish('Invalid API key. Please run /login', 1);
    await eventually(() => expect(s.runs()[0]!.running).toBeUndefined());
    expect(late()).toBe(false);
    expect(s.health.scheduleFailureStreak(s.row())).toBe(4);
  });

  it('keeps every open run, without pushing finished ones out of the history', async () => {
    const s = await setUp();
    const id = s.schedule.id;
    s.store.recordScheduleRun(id, { lastError: 'cannot queue', firedAt: new Date('2026-12-01T00:00:00.000Z') });
    for (let i = 0; i < 12; i += 1) {
      s.store.recordScheduleRun(id, {
        firedAt: new Date(Date.UTC(2026, 11, 1, 1, i)),
        running: { pid: process.pid, sent: `prompt ${i}` },
      });
    }
    expect(s.runs()).toHaveLength(13);
    expect(s.runs().at(-1)!.error).toBe('cannot queue');
    expect(s.runs().at(-2)!.running!.sent).toBe('prompt 0');
    for (let i = 0; i < 11; i += 1) s.store.recordScheduleRun(id, { firedAt: new Date(Date.UTC(2026, 11, 2, 0, i)) });
    // The limit is on finished ones.
    expect(s.runs().filter((r) => r.running)).toHaveLength(12);
    expect(s.runs().filter((r) => !r.running)).toHaveLength(10);
  });
});

describe('a prompt the person rewrites while it waits', { timeout: 40_000 }, () => {
  it.each([
    ['ends well', 0],
    ['fails', 1],
  ])('is judged by the turn that runs the new words, when it %s', async (_name, exitCode) => {
    const s = await bound('queue');
    await s.orch.send(s.target.id, 'Look at the inbox');
    await s.turns.started(1);
    await s.fire();
    await s.orch.editQueuedMessage(s.target.id, 0, 'Tidy only the inbox notes');
    s.outcome.sweepScheduleRuns();
    s.outcome.sweepScheduleRuns();
    s.turns.list[0]!.finish('Looked.');
    await s.turns.started(2);
    await judged();
    expect(s.runs()[0]!.running).toBeDefined();
    s.turns.list[1]!.finish(exitCode ? 'Invalid API key. Please run /login' : 'Done.', exitCode);
    await eventually(() => expect(s.runs()[0]!.running).toBeUndefined());
    expect(s.runs()[0]!.error ?? '').toContain(exitCode ? 'Invalid API key' : '');
    expect(Boolean(s.runs()[0]!.error)).toBe(exitCode === 1);
  });

  it('follows the one that was rewritten when two wait in line', async () => {
    const s = await bound('queue');
    await s.orch.send(s.target.id, 'Look at the inbox');
    await s.turns.started(1);
    await s.fire();
    await s.fire();
    await s.orch.editQueuedMessage(s.target.id, 1, 'Tidy only the inbox notes');
    expect(s.runs().map((r) => r.running!.sent)).toEqual(['Tidy only the inbox notes', SENT]);
    s.turns.list[0]!.finish('Looked.');
    await s.turns.started(2);
    s.turns.list[1]!.finish();
    await eventually(() => expect(s.runs()[1]!.running).toBeUndefined());
    expect(s.runs()[0]!.running).toBeDefined();
    await s.turns.started(3);
    s.turns.list[2]!.finish('Invalid API key. Please run /login', 1);
    await eventually(() => expect(s.runs()[0]!.running).toBeUndefined());
    expect(s.runs()[0]!.error).toContain('Invalid API key');
    expect(s.runs()[1]!.error).toBeUndefined();
  });

  it('follows two firings joined into the rewritten message', async () => {
    const s = await bound('queue');
    await s.orch.send(s.target.id, 'Look at the inbox');
    await s.turns.started(1);
    await s.fire();
    await s.fire();
    // As a join leaves them: one queued message holding both.
    s.threads.updateThread(s.target.id, { queue: [`${SENT}\n${SENT}`] });
    await s.orch.editQueuedMessage(s.target.id, 0, 'Tidy only the inbox notes');
    s.outcome.sweepScheduleRuns();
    s.outcome.sweepScheduleRuns();
    expect(s.runs().filter((r) => r.running)).toHaveLength(2);
    s.turns.list[0]!.finish('Looked.');
    await s.turns.started(2);
    s.turns.list[1]!.finish();
    await eventually(() => expect(s.runs().filter((r) => r.running)).toEqual([]));
    expect(s.runs().map((r) => r.error)).toEqual([undefined, undefined]);
  });
});

describe('an archived chat no turn end will settle', { timeout: 40_000 }, () => {
  it('records one waiting out a session limit as stopped', async () => {
    const { updateAdvancedSettings } = await import('../store/app-settings.js');
    updateAdvancedSettings({ usageOnLimit: 'wait_reset' });
    const s = await setUp({ archiveChat: false });
    await s.fire();
    await s.turns.started(1);
    const id = s.runs()[0]!.threadId!;
    s.turns.list[0]!.finish("You've hit your session limit · resets 5pm (Europe/Paris)", 1);
    await eventually(() => expect(s.threads.readThread(id)!.quotaResumeAt).toBeTruthy());
    await judged();
    expect(s.runs()[0]!.running).toBeDefined();
    await s.orch.archive(id);
    s.outcome.sweepScheduleRuns();
    expect(s.runs()[0]!.running).toBeUndefined();
    expect(s.runs()[0]!.error).toBe(s.outcome.RUN_STOPPED_ERROR);
  });

  it('does not say a run ran when a sweep finds its chat archived', async () => {
    const s = await setUp({ archiveChat: false });
    await s.fire();
    await s.turns.started(1);
    const id = s.runs()[0]!.threadId!;
    // Quit mid-turn, then the chat is archived with nothing listening.
    s.runner.clearScheduleTimers();
    vi.resetModules();
    const next = await load();
    next.threads.updateThread(id, { status: 'archived' });
    next.outcome.sweepScheduleRuns();
    const run = next.store.getSchedule(s.schedule.id)!.runs[0]!;
    expect(run.running).toBeUndefined();
    expect(run.error).toBe(next.outcome.RUN_ARCHIVED_UNSEEN_ERROR);
  });
});

describe('one that continues a chat with a turn open', { timeout: 40_000 }, () => {
  it.each([
    ['ends well', 0],
    ['fails', 1],
  ])('judges a prompt joined onto a message not yet sent to the agent, when the turn %s', async (_name, exitCode) => {
    let release!: () => void;
    compose.hold = new Promise<void>((resolve) => (release = resolve));
    const s = await bound();
    await s.orch.send(s.target.id, 'Look at the inbox');
    await eventually(() => expect(compose.holding).toBe(1));
    // Its message is in the transcript, stamped before this run.
    await new Promise((resolve) => setTimeout(resolve, 20));
    await s.fire();
    expect(s.asked()).toEqual([`Look at the inbox\n${SENT}`]);
    expect(s.runs()[0]!.running!.from! < s.runs()[0]!.at).toBe(true);
    release();
    await s.turns.started(1);
    s.outcome.sweepScheduleRuns();
    s.outcome.sweepScheduleRuns();
    expect(s.runs()[0]!.running).toBeDefined();
    s.turns.list[0]!.finish(exitCode ? 'Invalid API key. Please run /login' : 'Done.', exitCode);
    await eventually(() => expect(s.runs()[0]!.running).toBeUndefined());
    expect(Boolean(s.runs()[0]!.error)).toBe(exitCode === 1);
    expect(s.turns.list).toHaveLength(1);
  });

  it('judges a prompt joined onto a queued message', async () => {
    const s = await bound();
    s.threads.updateThread(s.target.id, { queue: ['Look at the inbox'], status: 'queued' });
    await s.fire();
    await s.turns.started(1);
    expect(s.asked()).toEqual([`Look at the inbox\n${SENT}`]);
    s.turns.list[0]!.finish();
    await eventually(() => expect(s.runs()[0]!.running).toBeUndefined());
    expect(s.runs()[0]!.error).toBeUndefined();
  });

  it.each([
    ['ends well', 0],
    ['fails', 1],
  ])('interrupts a turn that has not replied, and records the joined one when it %s', async (_name, exitCode) => {
    const s = await bound();
    await s.orch.send(s.target.id, 'Look at the inbox');
    await s.turns.started(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await s.fire();
    // As before: the open turn is stopped and both go to the agent together.
    expect(s.turns.list[0]!.kill).toHaveBeenCalled();
    await s.turns.started(2);
    await judged();
    s.outcome.sweepScheduleRuns();
    expect(s.runs()[0]!.running).toBeDefined();
    s.turns.list[1]!.finish(exitCode ? 'Invalid API key. Please run /login' : 'Done.', exitCode);
    await eventually(() => expect(s.runs()[0]!.running).toBeUndefined());
    expect(Boolean(s.runs()[0]!.error)).toBe(exitCode === 1);
    expect(s.asked()).toEqual([`Look at the inbox\n${SENT}`]);
  });

  it('interrupts a turn that has replied, and records its own turn, not that one', async () => {
    const s = await bound();
    const { readTurnLiveParts } = await import('../store/turn-live.js');
    await s.orch.send(s.target.id, 'Look at the inbox');
    await s.turns.started(1);
    s.turns.list[0]!.say('Looking');
    await eventually(() => expect(readTurnLiveParts(s.target.id).length).toBeGreaterThan(0));
    await s.fire();
    expect(s.turns.list[0]!.kill).toHaveBeenCalled();
    await s.turns.started(2);
    await judged();
    expect(s.runs()[0]!.running).toBeDefined();
    s.turns.list[1]!.finish();
    await eventually(() => expect(s.runs()[0]!.running).toBeUndefined());
    expect(s.runs()[0]!.error).toBeUndefined();
  });

  it('records two firings waiting in line each from its own turn', async () => {
    const s = await bound('queue');
    await s.orch.send(s.target.id, 'Look at the inbox');
    await s.turns.started(1);
    await s.fire();
    await s.fire();
    expect(s.threads.readThread(s.target.id)!.queue).toEqual([SENT, SENT]);
    s.turns.list[0]!.finish('Looked.');
    await s.turns.started(2);
    s.turns.list[1]!.finish('Invalid API key. Please run /login', 1);
    await eventually(() => expect(s.runs()[1]!.running).toBeUndefined());
    expect(s.runs()[1]!.error).toBeDefined();
    await s.turns.started(3);
    expect(s.runs()[0]!.running).toBeDefined();
    s.turns.list[2]!.finish();
    await eventually(() => expect(s.runs()[0]!.running).toBeUndefined());
    expect(s.runs()[0]!.error).toBeUndefined();
  });

  it('is not refused as still going while an earlier run waits behind a Stop', async () => {
    const s = await bound('queue');
    await s.orch.send(s.target.id, 'Look at the inbox');
    await s.turns.started(1);
    await s.fire();
    s.orch.stop(s.target.id, { clearQueue: false });
    await judged();
    expect(s.runs()[0]!.running).toBeDefined();

    // Run now sends again, and the new message releases the queue, as before.
    await expect(s.fire()).resolves.toMatchObject({ lastError: null });
    await s.turns.started(2);
    s.turns.list[1]!.finish();
    await s.turns.started(3);
    s.turns.list[2]!.finish();
    await eventually(() => expect(s.runs().filter((r) => r.running)).toEqual([]));
    expect(s.runs().map((r) => r.error)).toEqual([undefined, undefined]);
  });
});

describe('a restart mid-run', { timeout: 40_000 }, () => {
  /** Quit with a turn running: everything in memory goes, the files stay. */
  async function quit(s: Awaited<ReturnType<typeof setUp>>, beforeReset?: () => Promise<void>) {
    await s.fire();
    await s.turns.started(1);
    await beforeReset?.();
    s.runner.clearScheduleTimers();
    vi.resetModules();
  }

  it('after a crash or plain quit, records it as interrupted', async () => {
    const s = await setUp();
    await quit(s);
    const next = await load();
    const id = s.schedule.id;
    const threadId = next.store.getSchedule(id)!.runs[0]!.threadId!;
    // A pid no process has.
    next.threads.updateThread(threadId, { agentPid: 2_000_000_000 });
    next.orch.healStaleRunningTurns();
    next.outcome.sweepScheduleRuns();
    expect(next.store.getSchedule(id)!.runs[0]!.error).toBe(next.outcome.RUN_INTERRUPTED_ERROR);
  });

  it('after a restart to update, waits for the continue and records that', async () => {
    const s = await setUp();
    await quit(s, async () => {
      const { recordRestartResume } = await import('./restart-resume.js');
      recordRestartResume(s.orch);
    });
    const next = await load();
    const { queueRestartResume } = await import('./restart-resume.js');
    const run = () => next.store.getSchedule(s.schedule.id)!.runs[0]!;
    expect(await queueRestartResume(next.orch)).toEqual([run().threadId]);
    // The launch arms the timers, which hears turns end for the runs still open.
    next.runner.armSchedules();
    next.outcome.sweepScheduleRuns();
    expect(run().running).toBeDefined();
    await new Promise((resolve) => setTimeout(resolve, 50));
    next.orch.adoptPersistedQueues();
    await s.turns.started(2);
    s.turns.list[1]!.finish();
    await eventually(() => expect(run().running).toBeUndefined());
    expect(run().error).toBeUndefined();
  });
});
