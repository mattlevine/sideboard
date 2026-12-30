import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Thread, ThreadMessage } from '../types/thread.js';
import type { GateAnswer, GateRun, ScheduleGate } from './schedule-gate.js';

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

const prevData = process.env.SIDEBOARD_APP_DATA;
let dataDir: string;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'sb-sched-outcome-'));
  process.env.SIDEBOARD_APP_DATA = dataDir;
  process.env.SIDEBOARD_SECRET_VAULT = 'plain';
});

afterEach(async () => {
  const runner = await import('./schedule-runner.js');
  const { setScheduleGate } = await import('./schedule-gate.js');
  runner.clearScheduleTimers();
  runner.setScheduleFireHooks(null);
  setScheduleGate(null);
  vi.useRealTimers();
  if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
  else process.env.SIDEBOARD_APP_DATA = prevData;
  delete process.env.SIDEBOARD_SECRET_VAULT;
  rmSync(dataDir, { recursive: true, force: true });
  vi.resetModules();
});

async function load() {
  const store = await import('../store/schedules.js');
  const threads = await import('../store/thread-store.js');
  const runner = await import('./schedule-runner.js');
  const outcome = await import('./schedule-outcome.js');
  const gates = await import('./schedule-gate.js');
  const health = await import('../store/schedule-health.js');
  return { store, threads, runner, outcome, gates, health };
}

/** A stand-in for the cloud's claims: says what it is told to, and remembers how each claim closed. */
function stubGate(over: Partial<ScheduleGate> & { answer?: () => GateAnswer } = {}) {
  const closed: boolean[] = [];
  const asked: { id: string; manual: boolean }[] = [];
  const grant = (): GateRun => ({ ended: new AbortController().signal, done: (counted) => void closed.push(counted) });
  const gate: ScheduleGate = {
    gates: () => true,
    dueAt: (_id, own) => own,
    claim: async (id, { manual }) => {
      asked.push({ id, manual });
      return over.answer ? over.answer() : { run: grant() };
    },
    ...over,
  };
  return { gate, grant, closed, asked };
}

type Loaded = Awaited<ReturnType<typeof load>>;

function hourly(store: Loaded['store'], over: Partial<Parameters<Loaded['store']['createSchedule']>[0]> = {}) {
  return store.createSchedule({
    name: 'Tidy notes',
    prompt: 'Tidy the notes',
    when: { kind: 'every', every: '1h' },
    createdBy: 'ui',
    ...over,
  });
}

function chat(threads: Loaded['threads'], title = 'Notes'): Thread {
  const row = threads.createEmptyThread({
    title,
    sourceType: 'orchestration',
    sourceRef: title,
    branchName: 'global',
    worktreePath: dataDir,
    repoPath: 'global',
    agent: 'claude',
    status: 'idle',
  });
  threads.writeThread(row);
  return row;
}

/** Fire hooks that put the prompt in the chat's queue, as a send does. */
function queueingHooks(runner: Loaded['runner'], threads: Loaded['threads']) {
  const sends: string[] = [];
  runner.setScheduleFireHooks({
    findThread: (id) => threads.readThread(id),
    send: async (id, prompt) => {
      sends.push(prompt);
      return threads.updateThread(id, { queue: [prompt], status: 'queued' });
    },
    startOrchestration: async (opts) => {
      sends.push(opts.goal);
      const made = chat(threads, 'Fresh');
      opts.onChatCreated?.(made.id);
      return threads.updateThread(made.id, { queue: [opts.goal], status: 'queued' });
    },
  });
  return sends;
}

/** The chat's turn on its queued prompt, ended. */
function endTurn(threads: Loaded['threads'], id: string, over: Partial<Thread> = {}) {
  const row = threads.readThread(id)!;
  const prompt = row.queue[0]!;
  const messages: ThreadMessage[] = [
    ...row.messages,
    { role: 'user', text: prompt, ts: new Date().toISOString() },
    { role: 'agent', text: 'done', ts: new Date().toISOString() },
  ];
  threads.updateThread(id, { queue: [], messages, status: 'idle', lastError: null, ...over });
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 400));

describe('judgeScheduleRun', () => {
  const at = '2026-12-01T10:00:00.000Z';
  const sent = '[Scheduled: Tidy notes]\nTidy the notes';
  const base = (over: Partial<Thread> = {}): Thread =>
    ({
      id: 'c1',
      status: 'idle',
      queue: [],
      messages: [{ role: 'user', text: sent, ts: '2026-12-01T10:00:01.000Z' }],
      lastError: null,
      ...over,
    }) as Thread;

  async function judge(thread: Thread | null, running: { since?: string } = {}, now = thread, createdAt = () => null as string | null) {
    const { judgeScheduleRun } = await import('./schedule-outcome.js');
    return judgeScheduleRun({ at, running: { pid: 1, sent, ...running }, ended: thread, now, createdAt });
  }

  it('counts a turn that ended normally, joined text included', async () => {
    expect(await judge(base())).toEqual({ error: null });
    // Words sent while it waited are joined onto it, and the message is made as the turn starts.
    const joined = base({ messages: [{ role: 'user', text: `${sent}\nand the inbox`, ts: '2026-12-01T10:04:00.000Z' }] });
    expect(await judge(joined)).toEqual({ error: null });
  });

  it('records a failed turn with what it said', async () => {
    expect(await judge(base({ status: 'error', lastError: 'exit 1: sign in again' }))).toEqual({ error: 'exit 1: sign in again' });
  });

  it('does not take an earlier firing of the same prompt for this one', async () => {
    const before = base({ messages: [{ role: 'user', text: sent, ts: '2026-12-01T09:00:01.000Z' }] });
    expect(await judge(before)).toBe('never');
  });

  it('waits while its prompt is queued, or a continue of its turn is', async () => {
    expect(await judge(base({ messages: [], queue: [sent], status: 'queued' }))).toBe('open');
    const crashed = base({ status: 'error', queue: ['The previous agent process ended before it finished. Error:\nx'] });
    expect(await judge(crashed)).toBe('open');
  });

  it('tells a stop, a new message and a crash apart', async () => {
    const { RUN_INTERRUPTED_ERROR, RUN_STOPPED_ERROR } = await import('./schedule-outcome.js');
    expect(await judge(base({ status: 'stopped', lastError: 'Stopped by the user' }))).toEqual({ error: RUN_STOPPED_ERROR });
    const steered = base({ status: 'stopped', lastError: 'Stopped to send the next prompt', queue: ['actually, look here'] });
    expect(await judge(steered)).toEqual({ error: null });
    const crash = base({ status: 'stopped', lastError: 'Process died', stop: { kind: 'crash' } as Thread['stop'] });
    expect(await judge(crash)).toEqual({ error: RUN_INTERRUPTED_ERROR });
  });

  it('carries on through a session limit, here or in a new chat', async () => {
    expect(await judge(base({ quotaResumeAt: '2026-12-01T15:00:00.000Z' }))).toEqual({ carriesOnIn: 'c1' });
    const moved = base({ status: 'error', quotaContinuationIds: ['c2'] });
    expect(await judge(moved, {}, moved, () => '2026-12-01T10:05:00.000Z')).toEqual({ carriesOnIn: 'c2' });
    // One made before this run is not where it went.
    expect(await judge(moved, {}, moved, () => '2026-11-30T10:05:00.000Z')).toMatchObject({ error: expect.any(String) });
    // Once carried on, any turn of that chat is its own.
    const resumed = base({ messages: [{ role: 'user', text: 'Continue.', ts: '2026-12-01T15:00:05.000Z' }] });
    expect(await judge(resumed, { since: '2026-12-01T15:00:00.000Z' })).toEqual({ error: null });
  });

  it('a chat that is gone failed it', async () => {
    const { RUN_CHAT_GONE_ERROR } = await import('./schedule-outcome.js');
    expect(await judge(null)).toEqual({ error: RUN_CHAT_GONE_ERROR });
  });
});

describe('a prompt automation the cloud also runs', () => {
  it('asks first, and is recorded and closes its claim when the turn ends', async () => {
    const { store, threads, runner, outcome, gates } = await load();
    const target = chat(threads);
    const schedule = hourly(store, { threadId: target.id });
    const { gate, closed, asked } = stubGate();
    gates.setScheduleGate(gate);
    queueingHooks(runner, threads);

    const fired = await runner.fireSchedule(schedule.id);
    expect(asked).toEqual([{ id: schedule.id, manual: true }]);
    expect(fired.runs[0]).toMatchObject({ threadId: target.id, running: { pid: process.pid } });
    expect(fired.pendingRun).toBeNull();
    expect(closed).toEqual([]);

    // Another turn ending in the chat says nothing about this one.
    outcome.noteScheduleTurnEnd(target.id);
    await settled();
    expect(closed).toEqual([]);

    endTurn(threads, target.id);
    outcome.noteScheduleTurnEnd(target.id);
    await settled();
    expect(closed).toEqual([true]);
    const done = store.getSchedule(schedule.id)!;
    expect(done.runs).toHaveLength(1);
    expect(done.runs[0]!.running).toBeUndefined();
    expect(done.runs[0]!.error).toBeUndefined();
    expect(done.lastError).toBeNull();
  });

  it('records a failed turn as a failure, and three of them reach Needs you', async () => {
    const { store, threads, runner, outcome, gates, health } = await load();
    const target = chat(threads);
    const schedule = hourly(store, { threadId: target.id });
    const { gate, closed } = stubGate();
    gates.setScheduleGate(gate);
    queueingHooks(runner, threads);

    for (let i = 0; i < 3; i += 1) {
      await runner.fireSchedule(schedule.id);
      // A run still going neither clears nor adds to the streak.
      expect(health.scheduleFailureStreak(store.getSchedule(schedule.id)!)).toBe(i);
      endTurn(threads, target.id, { status: 'error', lastError: 'exit 1: sign in again' });
      outcome.noteScheduleTurnEnd(target.id);
      await settled();
    }
    expect(closed).toEqual([false, false, false]);
    const row = store.getSchedule(schedule.id)!;
    expect(row.lastError).toBe('exit 1: sign in again');
    expect(health.scheduleNeedsAttention(row)).toBe(true);
  });

  it('a sweep settles a run whose turn end was missed, and one whose prompt was removed', async () => {
    const { store, threads, runner, outcome, gates } = await load();
    const target = chat(threads);
    const schedule = hourly(store, { threadId: target.id });
    const { gate, closed } = stubGate();
    gates.setScheduleGate(gate);
    queueingHooks(runner, threads);

    await runner.fireSchedule(schedule.id);
    outcome.sweepScheduleRuns();
    expect(closed).toEqual([]);
    endTurn(threads, target.id);
    outcome.sweepScheduleRuns();
    expect(closed).toEqual([true]);

    await runner.fireSchedule(schedule.id);
    threads.updateThread(target.id, { queue: [], status: 'idle' });
    // The first sweep may have caught it between the queue and the transcript.
    outcome.sweepScheduleRuns();
    expect(closed).toEqual([true]);
    outcome.sweepScheduleRuns();
    expect(closed).toEqual([true, false]);
    expect(store.getSchedule(schedule.id)!.lastError).toBe(outcome.RUN_NEVER_RAN_ERROR);
  });

  it('a run left open by an app that is gone is settled from its chat', async () => {
    const { store, threads, outcome } = await load();
    const target = chat(threads);
    const schedule = hourly(store, { threadId: target.id });
    const firedAt = new Date();
    store.recordScheduleRun(schedule.id, {
      lastThreadId: target.id,
      firedAt,
      // A pid no process has.
      running: { pid: 2_000_000_000, sent: '[Scheduled: Tidy notes]\nTidy the notes' },
    });
    threads.updateThread(target.id, {
      messages: [{ role: 'user', text: '[Scheduled: Tidy notes]\nTidy the notes', ts: new Date().toISOString() }],
      status: 'stopped',
      lastError: 'Process died',
      stop: { kind: 'crash', reason: 'Process died', at: new Date().toISOString() } as Thread['stop'],
    });
    outcome.sweepScheduleRuns();
    expect(store.getSchedule(schedule.id)!.runs[0]!.error).toBe(outcome.RUN_INTERRUPTED_ERROR);
  });

  it('closes the claim as not counted when the prompt never goes in', async () => {
    const { store, threads, runner, gates } = await load();
    const target = chat(threads);
    const schedule = hourly(store, { threadId: target.id });
    const { gate, closed } = stubGate();
    gates.setScheduleGate(gate);
    runner.setScheduleFireHooks({
      findThread: (id) => threads.readThread(id),
      send: async () => {
        throw new Error('cannot queue');
      },
      startOrchestration: async () => {
        throw new Error('unused');
      },
    });
    const fired = await runner.fireSchedule(schedule.id);
    expect(fired.lastError).toBe('cannot queue');
    expect(fired.runs[0]!.running).toBeUndefined();
    expect(closed).toEqual([false]);
  });

  it('skips an occurrence the cloud ran: nothing sent, no run row, the next time moves on', async () => {
    const { store, threads, runner, gates } = await load();
    const schedule = hourly(store);
    const sends = queueingHooks(runner, threads);
    gates.setScheduleGate(stubGate({ answer: () => ({ skip: true }) }).gate);
    const dueAt = Date.parse(schedule.nextRunAt);
    const after = await runner.fireSchedule(schedule.id, { dueAt });
    expect(sends).toEqual([]);
    expect(after.runs).toEqual([]);
    expect(Date.parse(after.nextRunAt)).toBeGreaterThan(dueAt);
    expect(after.enabled).toBe(true);

    const once = hourly(store, { when: { kind: 'once', at: new Date(Date.now() + 60_000).toISOString() } });
    expect((await runner.fireSchedule(once.id, { dueAt: Date.parse(once.nextRunAt) })).enabled).toBe(false);
  });

  it('waits when the cloud does not answer: nothing sent or moved, and Run now says why', async () => {
    const { store, threads, runner, gates } = await load();
    const schedule = hourly(store);
    const sends = queueingHooks(runner, threads);
    gates.setScheduleGate(stubGate({ answer: () => ({ waiting: true }) }).gate);
    const held = await runner.fireSchedule(schedule.id, { dueAt: Date.parse(schedule.nextRunAt) });
    expect(held.nextRunAt).toBe(schedule.nextRunAt);
    expect(held.runs).toEqual([]);
    expect(held.pendingRun).toBeFalsy();
    await expect(runner.fireSchedule(schedule.id)).rejects.toThrow(gates.PROMPT_GATE_WAITING_ERROR);
    expect(sends).toEqual([]);
  });

  it('runs nothing for one turned off while it asked', async () => {
    const { store, threads, runner, gates } = await load();
    const schedule = hourly(store);
    const sends = queueingHooks(runner, threads);
    const stub = stubGate();
    gates.setScheduleGate({
      ...stub.gate,
      claim: async () => {
        store.updateSchedule(schedule.id, { enabled: false });
        return { run: stub.grant() };
      },
    });
    await runner.fireSchedule(schedule.id, { dueAt: Date.parse(schedule.nextRunAt) });
    expect(sends).toEqual([]);
    expect(stub.closed).toEqual([false]);
  });

  it('fires at the cloud host’s time, with no back-off, and never when the host says never', async () => {
    const { store, threads, runner, gates } = await load();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-12-01T07:00:00.000Z'));
    const schedule = hourly(store);
    const sends = queueingHooks(runner, threads);
    // Failing for a while: alone it would wait out its back-off.
    for (let i = 0; i < 5; i += 1) store.recordScheduleRun(schedule.id, { lastError: 'no', firedAt: new Date() });
    let hostDue = Date.now() + 10 * 60_000;
    const stub = stubGate({ dueAt: () => hostDue });
    gates.setScheduleGate({
      ...stub.gate,
      // As the real one: after a claim there is no next time until the host gives one.
      claim: async (id, opts) => {
        hostDue = Number.NaN;
        return stub.gate.claim(id, opts);
      },
    });
    runner.armSchedules();
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(sends).toEqual([]);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(sends).toHaveLength(1);

    runner.armSchedules();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
    expect(sends).toHaveLength(1);
  });

  it('a switched-off one is not asked about, and is recorded when its turn ends', async () => {
    const { store, threads, runner, outcome, gates } = await load();
    const target = chat(threads);
    const schedule = hourly(store, { threadId: target.id });
    const stub = stubGate({ gates: () => false });
    gates.setScheduleGate(stub.gate);
    queueingHooks(runner, threads);
    const fired = await runner.fireSchedule(schedule.id);
    expect(stub.asked).toEqual([]);
    expect(fired.runs[0]).toMatchObject({ threadId: target.id, running: { pid: process.pid } });

    endTurn(threads, target.id);
    outcome.noteScheduleTurnEnd(target.id);
    await settled();
    expect(store.getSchedule(schedule.id)!.runs).toEqual([{ at: fired.lastRunAt, threadId: target.id, promptSent: true }]);
    expect(stub.closed).toEqual([]);
  });

  it('the ticket trigger is never asked about', async () => {
    const { store, runner, gates } = await load();
    const schedule = hourly(store, { when: { kind: 'ticket-assigned' }, prompt: '' });
    const stub = stubGate();
    gates.setScheduleGate(stub.gate);
    await runner.fireSchedule(schedule.id);
    expect(stub.asked).toEqual([]);
  });

  it.each([
    ['ends well', 0, undefined, true],
    ['fails', 1, 'error', false],
  ])('with the real orchestrator, a turn that %s closes the claim then', async (_name, exitCode, error, counted) => {
    let finish!: () => void;
    const done = new Promise<void>((resolve) => (finish = resolve));
    spawnAgentTurn.mockReset();
    spawnAgentTurn.mockResolvedValue({
      pid: 0,
      kill: vi.fn(),
      done: done.then(() => ({
        exitCode,
        sessionId: 's1',
        assistantText: exitCode === 0 ? 'Tidied.' : 'Invalid API key. Please run /login',
        parts: [],
        usage: null,
      })),
    });
    const { store, runner, gates, threads } = await load();
    const schedule = hourly(store, { agent: 'claude', archiveChat: false });
    const { gate, closed } = stubGate();
    gates.setScheduleGate(gate);

    const fired = await runner.fireSchedule(schedule.id);
    expect(fired.runs[0]!.running).toBeDefined();
    await vi.waitFor(() => expect(spawnAgentTurn).toHaveBeenCalled(), { timeout: 15_000 });
    expect(closed).toEqual([]);

    finish();
    await vi.waitFor(() => expect(closed).toEqual([counted]), { timeout: 15_000 });
    const row = store.getSchedule(schedule.id)!;
    expect(row.runs[0]!.running).toBeUndefined();
    expect(Boolean(row.runs[0]!.error)).toBe(error === 'error');
    expect(threads.readThread(row.runs[0]!.threadId!)).toBeTruthy();
  }, 30_000);
});

/** The real orchestrator's agent turns, each ended by the test. A kill ends one, as it does a process. */
function agentTurns() {
  const list: { finish: (text?: string, exitCode?: number) => void; kill: ReturnType<typeof vi.fn> }[] = [];
  spawnAgentTurn.mockReset();
  spawnAgentTurn.mockImplementation(async () => {
    let end!: (result: unknown) => void;
    const done = new Promise((resolve) => (end = resolve));
    const finish = (assistantText = 'Tidied.', exitCode = 0) => end({ exitCode, sessionId: 's1', assistantText, parts: [], usage: null });
    const kill = vi.fn(() => finish('', 143));
    list.push({ finish, kill });
    return { pid: 0, kill, done };
  });
  const started = (n: number) => vi.waitFor(() => expect(list).toHaveLength(n), { timeout: 15_000 });
  return { list, started };
}

const eventually = (assert: () => void) => vi.waitFor(assert, { timeout: 15_000 });

/** A switched-on automation in the real orchestrator. */
async function shared(over: Parameters<typeof hourly>[1] = {}) {
  const turns = agentTurns();
  const loaded = await load();
  const { getOrchestrator } = await import('./orchestrator.js');
  const stub = stubGate();
  loaded.gates.setScheduleGate(stub.gate);
  const schedule = hourly(loaded.store, { agent: 'claude', ...over });
  const run = () => loaded.store.getSchedule(schedule.id)!.runs[0]!;
  return { ...loaded, orch: getOrchestrator(), turns, closed: stub.closed, schedule, run };
}

describe('with the real orchestrator', { timeout: 40_000 }, () => {
  it.each(['switch_account', 'switch_agent'] as const)('counts a run that moves at a session limit (%s) and ends well', async (usageOnLimit) => {
    const { addManagedAccount, updateAdvancedSettings } = await import('../store/app-settings.js');
    updateAdvancedSettings({ usageOnLimit });
    if (usageOnLimit === 'switch_account') addManagedAccount('claude', 'Second');
    const { runner, threads, outcome, turns, closed, schedule, run } = await shared({ archiveChat: false });

    await runner.fireSchedule(schedule.id);
    const first = run().threadId!;
    await turns.started(1);
    turns.list[0]!.finish("You've hit your session limit · resets 5pm (Europe/Paris)", 1);
    await turns.started(2);
    await eventually(() => expect(run().threadId).not.toBe(first));
    turns.list[1]!.finish();
    await eventually(() => expect(threads.readThread(run().threadId!)!.status).toBe('idle'));
    await settled();
    outcome.sweepScheduleRuns();
    outcome.sweepScheduleRuns();
    expect(closed).toEqual([true]);
    expect(run().error).toBeUndefined();
  });

  it('queues behind a turn that has not replied, and is not joined onto its message', async () => {
    const { runner, threads, orch, turns, closed, schedule, run } = await shared();
    const target = chat(threads);
    const { updateSchedule } = await import('../store/schedules.js');
    updateSchedule(schedule.id, { threadId: target.id });

    await orch.send(target.id, 'Look at the inbox');
    await turns.started(1);
    await runner.fireSchedule(schedule.id);
    expect(turns.list[0]!.kill).not.toHaveBeenCalled();
    turns.list[0]!.finish('Looked.');
    await turns.started(2);
    expect(closed).toEqual([]);
    turns.list[1]!.finish();
    await eventually(() => expect(closed).toEqual([true]));
    expect(run().error).toBeUndefined();
    const asked = threads.readThread(target.id)!.messages.filter((m) => m.role === 'user');
    expect(asked.map((m) => m.text)).toEqual(['Look at the inbox', '[Scheduled: Tidy notes]\nTidy the notes']);
  });

  it('records a run whose chat is archived mid-turn as stopped', async () => {
    const { runner, outcome, orch, turns, closed, schedule, run } = await shared({ archiveChat: false });
    await runner.fireSchedule(schedule.id);
    await turns.started(1);
    await orch.archive(run().threadId!);
    await eventually(() => expect(closed).toEqual([false]));
    expect(run().error).toBe(outcome.RUN_STOPPED_ERROR);
  });

  it('counts a one-off that archives itself when it finishes', async () => {
    const { runner, threads, turns, closed, schedule, run } = await shared();
    await runner.fireSchedule(schedule.id);
    await turns.started(1);
    turns.list[0]!.finish();
    await eventually(() => expect(threads.readThread(run().threadId!)!.status).toBe('archived'));
    await eventually(() => expect(closed).toEqual([true]));
    expect(run().error).toBeUndefined();
  });

  it('keeps a queued run open through a Stop on the turn before it, and records it when it runs', async () => {
    const { runner, threads, outcome, orch, turns, closed, schedule, run } = await shared();
    const target = chat(threads);
    const { updateSchedule } = await import('../store/schedules.js');
    updateSchedule(schedule.id, { threadId: target.id });

    await orch.send(target.id, 'Look at the inbox');
    await turns.started(1);
    await runner.fireSchedule(schedule.id);
    orch.stop(target.id, { clearQueue: false });
    await settled();
    outcome.sweepScheduleRuns();
    expect(closed).toEqual([]);
    expect(run().running).toBeDefined();

    await orch.sendQueuedMessageNow(target.id, 0);
    await turns.started(2);
    turns.list[1]!.finish();
    await eventually(() => expect(closed).toEqual([true]));
    expect(run().error).toBeUndefined();
  });
});

describe('a run left behind', () => {
  it('waiting on a chat that is archived, was stopped', async () => {
    const { judgeScheduleRun, RUN_STOPPED_ERROR } = await import('./schedule-outcome.js');
    const at = '2026-12-01T10:00:00.000Z';
    const thread = { id: 'c1', status: 'archived', queue: ['Tidy'], messages: [], lastError: null } as unknown as Thread;
    const running = { pid: 1, sent: 'Tidy' };
    expect(judgeScheduleRun({ at, running, ended: thread, now: thread, createdAt: () => null })).toEqual({ error: RUN_STOPPED_ERROR });
  });

  it('by a process id now in use again, is settled once it is past a run’s limit', async () => {
    const { store, threads, outcome } = await load();
    const left = (ago: number) => {
      const target = chat(threads);
      const schedule = hourly(store, { threadId: target.id });
      const firedAt = new Date(Date.now() - ago);
      const sent = '[Scheduled: Tidy notes]\nTidy the notes';
      store.recordScheduleRun(schedule.id, { lastThreadId: target.id, firedAt, running: { pid: process.ppid, sent } });
      threads.updateThread(target.id, { messages: [{ role: 'user', text: sent, ts: new Date().toISOString() }], status: 'idle' });
      return schedule.id;
    };
    const recent = left(60_000);
    const old = left(2 * 60 * 60_000);
    outcome.sweepScheduleRuns();
    expect(store.getSchedule(recent)!.runs[0]!.running).toBeDefined();
    expect(store.getSchedule(old)!.runs[0]!.running).toBeUndefined();
  });

  it('a refused Run now arms the timer again, though timers were armed while it asked', async () => {
    const { store, threads, runner, gates } = await load();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    vi.setSystemTime(new Date('2026-12-01T07:00:00.000Z'));
    const schedule = hourly(store);
    const sends = queueingHooks(runner, threads);
    const stub = stubGate();
    gates.setScheduleGate({
      ...stub.gate,
      claim: async (id, opts) => {
        if (!opts.manual) return stub.gate.claim(id, opts);
        // As a claim that moves a firing time does, while this one is still being asked.
        runner.armSchedules();
        return { waiting: true };
      },
    });
    runner.armSchedules();
    await expect(runner.fireSchedule(schedule.id)).rejects.toThrow(gates.PROMPT_GATE_WAITING_ERROR);
    await vi.advanceTimersByTimeAsync(61 * 60_000);
    expect(sends).toHaveLength(1);
  });
});
