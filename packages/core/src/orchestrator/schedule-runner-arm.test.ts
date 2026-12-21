import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Thread } from '../types/thread.js';

// Only the desktop host arms timers. These tests are that host.
vi.mock('../store/desktop-host.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../store/desktop-host.js')>()),
  isThisProcessDesktopHost: () => true,
}));

/**
 * Loop guard: a runner that re-arms inline spins on microtasks and never
 * yields, so a test timeout would never fire either. Every store read counts;
 * past the cap the read throws, which breaks the spin and fails the test.
 */
const READ_CAP = 500;
let reads = 0;
vi.mock('../store/schedules.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../store/schedules.js')>();
  const count = () => {
    reads += 1;
    if (reads > READ_CAP) throw new Error('schedule runner is spinning');
  };
  return {
    ...real,
    listSchedules: () => {
      count();
      return real.listSchedules();
    },
    getSchedule: (id: string) => {
      count();
      return real.getSchedule(id);
    },
  };
});

function chat(id: string, over: Partial<Thread> = {}): Thread {
  return {
    id,
    title: 'Brightsy daily AI cost review',
    status: 'idle',
    queue: [],
    messages: [],
    ...over,
  } as Thread;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A real macrotask turn: resolves only if the event loop is not starved. */
function realTick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('schedule runner arming', () => {
  const prevData = process.env.SIDEBOARD_APP_DATA;
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-sched-arm-'));
    process.env.SIDEBOARD_APP_DATA = dataDir;
    process.env.SIDEBOARD_SECRET_VAULT = 'plain';
    reads = 0;
    // setImmediate stays real so realTick() can prove the loop still turns.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
    // Day D, 07:00 UTC: the daily 08:00 job is created and due later today.
    vi.setSystemTime(new Date('2026-12-17T07:00:00.000Z'));
  });

  afterEach(async () => {
    const runner = await import('./schedule-runner.js');
    runner.clearScheduleTimers();
    runner.setScheduleFireHooks(null);
    vi.useRealTimers();
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
    delete process.env.SIDEBOARD_SECRET_VAULT;
    rmSync(dataDir, { recursive: true, force: true });
    vi.resetModules();
  });

  async function load() {
    const store = await import('../store/schedules.js');
    const runner = await import('./schedule-runner.js');
    runner.clearScheduleTimers();
    return { store, runner };
  }

  function dailyReview(store: typeof import('../store/schedules.js')) {
    return store.createSchedule({
      name: 'Brightsy daily AI cost review',
      prompt: 'Review yesterday’s AI cost',
      when: { kind: 'weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '08:00', tz: 'UTC' },
      archiveChat: false,
      createdBy: 'ui',
    });
  }

  it('fires an overdue job once while armSchedules runs again during a slow fire, and keeps the loop turning', async () => {
    const { store, runner } = await load();
    const schedule = dailyReview(store);
    expect(schedule.nextRunAt).toBe('2026-12-17T08:00:00.000Z');
    // Launch at 08:40: the 08:00 run is overdue.
    vi.setSystemTime(new Date('2026-12-17T08:40:00.000Z'));

    const slow = deferred<Thread>();
    let starts = 0;
    runner.setScheduleFireHooks({
      findThread: (id) => chat(id),
      send: async () => chat('unused'),
      startOrchestration: (opts) => {
        starts += 1;
        opts.onChatCreated?.('run-chat');
        return slow.promise;
      },
      discardChat: async () => {},
    });

    // reconcile() and the launch both arm.
    runner.armSchedules();
    runner.armSchedules();
    expect(starts).toBe(0); // Arming never fires inline.
    await vi.advanceTimersByTimeAsync(runner.SCHEDULE_MIN_ARM_DELAY_MS);
    expect(starts).toBe(1);

    // The occurrence is claimed and moved on before the slow work finishes.
    const claimed = store.getSchedule(schedule.id)!;
    expect(claimed.nextRunAt).toBe('2026-12-18T08:00:00.000Z');
    expect(claimed.pendingRun?.pid).toBe(process.pid);
    expect(claimed.pendingRun?.threadId).toBe('run-chat');

    // The schedules.json watcher and the headless re-arm keep arming mid-fire.
    for (let i = 0; i < 20; i += 1) runner.armSchedules();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(starts).toBe(1);
    await realTick();

    slow.resolve(chat('run-chat', { messages: [{ role: 'user' } as Thread['messages'][number]] }));
    await vi.advanceTimersByTimeAsync(runner.SCHEDULE_MIN_ARM_DELAY_MS);
    const after = store.getSchedule(schedule.id)!;
    expect(after.pendingRun).toBeNull();
    expect(after.runs).toHaveLength(1);
    expect(after.runs[0]).toMatchObject({ at: '2026-12-17T08:40:01.000Z', threadId: 'run-chat' });
    expect(after.runs[0]?.error).toBeUndefined();
    expect(after.nextRunAt).toBe('2026-12-18T08:00:00.000Z');

    // Re-armed after the fire, for tomorrow, not again today.
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(starts).toBe(1);
    expect(reads).toBeLessThan(READ_CAP);
    await realTick();
  });

  /**
   * The due timer runs on a monotonic clock, so Date.now() can read just before
   * the occurrence when it fires (the runner accepts up to 1 s early). That fire
   * must still move the job past the occurrence it is firing.
   */
  for (const earlyMs of [80, 900]) {
    it(`fires a daily job once when its timer fires ${earlyMs} ms early, and arms tomorrow`, async () => {
      const { store, runner } = await load();
      const schedule = dailyReview(store);
      const fires: string[] = [];
      runner.setScheduleFireHooks({
        findThread: (id) => chat(id),
        send: async () => chat('unused'),
        startOrchestration: async () => {
          fires.push(new Date().toISOString());
          return chat(`run-${fires.length}`, { messages: [{ role: 'user' } as Thread['messages'][number]] });
        },
        discardChat: async () => {},
      });
      runner.armSchedules(); // At 07:00 the 08:00 timer waits one hour.
      // The wall clock lags the timer: when it fires, Date.now() reads just before 08:00.
      vi.setSystemTime(new Date(Date.now() - earlyMs));
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(fires).toEqual([new Date(Date.parse('2026-12-17T08:00:00.000Z') - earlyMs).toISOString()]);

      // Minutes later: still one run, and the next one is tomorrow's.
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      const after = store.getSchedule(schedule.id)!;
      expect(fires).toHaveLength(1);
      expect(after.runs).toHaveLength(1);
      expect(after.pendingRun).toBeNull();
      expect(after.nextRunAt).toBe('2026-12-18T08:00:00.000Z');

      // Tomorrow's occurrence fires once.
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      expect(fires).toHaveLength(2);
      expect(store.getSchedule(schedule.id)!.nextRunAt).toBe('2026-12-19T08:00:00.000Z');
    });
  }

  it('Run now before a due occurrence leaves that occurrence to fire once', async () => {
    const { store, runner } = await load();
    const schedule = dailyReview(store);
    const fires: string[] = [];
    runner.setScheduleFireHooks({
      findThread: (id) => chat(id),
      send: async () => chat('unused'),
      startOrchestration: async () => {
        fires.push(new Date().toISOString());
        return chat(`run-${fires.length}`, { messages: [{ role: 'user' } as Thread['messages'][number]] });
      },
      discardChat: async () => {},
    });
    runner.armSchedules();

    // Run now at 07:30: one run, and 08:00 is still the next run.
    vi.setSystemTime(new Date('2026-12-17T07:30:00.000Z'));
    const manual = await runner.fireSchedule(schedule.id);
    expect(fires).toEqual(['2026-12-17T07:30:00.000Z']);
    expect(manual.nextRunAt).toBe('2026-12-17T08:00:00.000Z');

    // 08:00 fires once, even when its timer fires 80 ms early.
    await vi.advanceTimersByTimeAsync(runner.SCHEDULE_MIN_ARM_DELAY_MS);
    vi.setSystemTime(new Date(Date.now() - 80));
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(fires).toEqual(['2026-12-17T07:30:00.000Z', '2026-12-17T07:59:59.920Z']);
    const after = store.getSchedule(schedule.id)!;
    expect(after.runs).toHaveLength(2);
    expect(after.nextRunAt).toBe('2026-12-18T08:00:00.000Z');
  });

  it('Run now just after an early due fire does not bring that occurrence back', async () => {
    const { store, runner } = await load();
    const schedule = dailyReview(store);
    const fires: string[] = [];
    runner.setScheduleFireHooks({
      findThread: (id) => chat(id),
      send: async () => chat('unused'),
      startOrchestration: async () => {
        fires.push(new Date().toISOString());
        return chat(`run-${fires.length}`, { messages: [{ role: 'user' } as Thread['messages'][number]] });
      },
      discardChat: async () => {},
    });
    runner.armSchedules();
    // 07:59:59.100: the due timer fires 900 ms early and finishes at once.
    vi.setSystemTime(new Date(Date.now() - 900));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(fires).toEqual(['2026-12-17T07:59:59.100Z']);
    const fired = store.getSchedule(schedule.id)!;
    expect(fired.pendingRun).toBeNull();
    expect(fired.nextRunAt).toBe('2026-12-18T08:00:00.000Z');

    // 07:59:59.500, before the re-arm: Run now.
    await vi.advanceTimersByTimeAsync(400);
    const manual = await runner.fireSchedule(schedule.id);
    expect(fires).toEqual(['2026-12-17T07:59:59.100Z', '2026-12-17T07:59:59.500Z']);
    expect(manual.nextRunAt).toBe('2026-12-18T08:00:00.000Z');

    // Today's 08:00 already fired: no third chat.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fires).toHaveLength(2);
    expect(store.getSchedule(schedule.id)!.nextRunAt).toBe('2026-12-18T08:00:00.000Z');
  });

  it('Run now in the second before a due occurrence does not skip it', async () => {
    const { store, runner } = await load();
    const schedule = dailyReview(store);
    let starts = 0;
    runner.setScheduleFireHooks({
      findThread: (id) => chat(id),
      send: async () => chat('unused'),
      startOrchestration: async () => {
        starts += 1;
        return chat(`run-${starts}`, { messages: [{ role: 'user' } as Thread['messages'][number]] });
      },
      discardChat: async () => {},
    });
    vi.setSystemTime(new Date('2026-12-17T07:59:59.500Z'));
    const manual = await runner.fireSchedule(schedule.id);
    expect(manual.nextRunAt).toBe('2026-12-17T08:00:00.000Z');
    runner.armSchedules();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(starts).toBe(2);
    expect(store.getSchedule(schedule.id)!.nextRunAt).toBe('2026-12-18T08:00:00.000Z');
  });

  it('does not fire again when Sideboard relaunches mid-fire, and removes the empty chat it left', async () => {
    const first = await load();
    const schedule = dailyReview(first.store);
    vi.setSystemTime(new Date('2026-12-17T08:40:00.000Z'));
    let starts = 0;
    first.runner.setScheduleFireHooks({
      findThread: (id) => chat(id),
      send: async () => chat('unused'),
      startOrchestration: (opts) => {
        starts += 1;
        opts.onChatCreated?.('stuck-chat');
        return new Promise<Thread>(() => {}); // Never sends: the launch hung here.
      },
      discardChat: async () => {},
    });
    first.runner.armSchedules();
    await vi.advanceTimersByTimeAsync(first.runner.SCHEDULE_MIN_ARM_DELAY_MS);
    expect(starts).toBe(1);
    first.runner.clearScheduleTimers();

    // Relaunch: a fresh runner with no fire in flight, at 08:41.
    vi.resetModules();
    vi.setSystemTime(new Date('2026-12-17T08:41:00.000Z'));
    const second = await load();
    const discarded: string[] = [];
    second.runner.setScheduleFireHooks({
      findThread: (id) => chat(id), // The chat exists and is still empty.
      send: async () => chat('unused'),
      startOrchestration: async () => {
        starts += 1;
        return chat('second');
      },
      discardChat: async (id) => {
        discarded.push(id);
      },
    });
    second.runner.armSchedules();
    second.runner.armSchedules();
    await vi.advanceTimersByTimeAsync(30 * 60_000);

    expect(starts).toBe(1);
    expect(discarded).toEqual(['stuck-chat']);
    const after = second.store.getSchedule(schedule.id)!;
    expect(after.pendingRun).toBeNull();
    expect(after.nextRunAt).toBe('2026-12-18T08:00:00.000Z');
    expect(after.runs).toHaveLength(1);
    expect(after.runs[0]).toMatchObject({
      at: '2026-12-17T08:40:01.000Z',
      threadId: null,
      error: second.runner.INTERRUPTED_RUN_ERROR,
    });
  });

  it('leaves no empty chat when the fire fails before sending its prompt', async () => {
    const { store, runner } = await load();
    const schedule = dailyReview(store);
    const discarded: string[] = [];
    runner.setScheduleFireHooks({
      findThread: (id) => chat(id),
      send: async () => chat('unused'),
      startOrchestration: async (opts) => {
        opts.onChatCreated?.('half-made');
        throw new Error('Agent CLI not found');
      },
      discardChat: async (id) => {
        discarded.push(id);
      },
    });
    const after = await runner.fireSchedule(schedule.id);
    expect(discarded).toEqual(['half-made']);
    expect(after.lastError).toBe('Agent CLI not found');
    expect(after.lastThreadId).toBeNull();
    expect(after.pendingRun).toBeNull();
    expect(after.runs[0]).toMatchObject({ threadId: null, error: 'Agent CLI not found' });
  });

  it('keeps a chat whose prompt already went in when a later step fails', async () => {
    const { store, runner } = await load();
    const schedule = dailyReview(store);
    const discarded: string[] = [];
    runner.setScheduleFireHooks({
      findThread: (id) => chat(id, { queue: ['[Scheduled: Brightsy daily AI cost review]'] }),
      send: async () => chat('unused'),
      startOrchestration: async (opts) => {
        opts.onChatCreated?.('sent-chat');
        throw new Error('drain failed');
      },
      discardChat: async (id) => {
        discarded.push(id);
      },
    });
    const after = await runner.fireSchedule(schedule.id);
    expect(discarded).toEqual([]);
    expect(after.lastThreadId).toBe('sent-chat');
    expect(after.lastError).toBe('drain failed');
  });

  it('skips a job another live process is firing', async () => {
    const { store, runner } = await load();
    const schedule = dailyReview(store);
    vi.setSystemTime(new Date('2026-12-17T08:40:00.000Z'));
    // The parent process stands in for an MCP or CLI process mid-fire.
    const { claimScheduleRun } = await import('../store/schedule-claim.js');
    claimScheduleRun(schedule.id, new Date(), process.ppid);
    let starts = 0;
    runner.setScheduleFireHooks({
      findThread: () => null,
      send: async () => chat('unused'),
      startOrchestration: async () => {
        starts += 1;
        return chat('x');
      },
      discardChat: async () => {},
    });
    runner.armSchedules();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(await runner.fireSchedule(schedule.id)).toMatchObject({ id: schedule.id });
    expect(starts).toBe(0);
    expect(store.getSchedule(schedule.id)?.pendingRun?.pid).toBe(process.ppid);
  });

  it('backs off a job that keeps failing instead of retrying every interval', async () => {
    const { store, runner } = await load();
    const health = await import('../store/schedule-health.js');
    const schedule = store.createSchedule({
      name: 'Poll',
      prompt: 'Check the queue',
      when: { kind: 'every', every: '1m' },
      createdBy: 'ui',
    });
    const fires: number[] = [];
    runner.setScheduleFireHooks({
      findThread: () => null,
      send: async () => chat('unused'),
      startOrchestration: async () => {
        fires.push(Date.now());
        throw new Error('offline');
      },
      discardChat: async () => {},
    });
    runner.armSchedules();
    // Three tries a minute apart reach the limit.
    await vi.advanceTimersByTimeAsync(3 * 60_000 + 10_000);
    expect(fires).toHaveLength(3);
    const failing = store.getSchedule(schedule.id)!;
    expect(health.scheduleFailureStreak(failing)).toBe(3);
    expect(health.scheduleNeedsAttention(failing)).toBe(true);

    // Then the next try waits 15 minutes, not 1.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fires).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(fires).toHaveLength(4);
    expect(fires[3]! - fires[2]!).toBeGreaterThanOrEqual(15 * 60_000);
  });

  it('expires a fire stuck in this process after 30 minutes and ignores its late completion', async () => {
    const { store, runner, health } = { ...(await load()), health: await import('../store/schedule-health.js') };
    const schedule = dailyReview(store);
    vi.setSystemTime(new Date('2026-12-17T08:40:00.000Z'));
    const stuck = deferred<Thread>();
    const discarded: string[] = [];
    let starts = 0;
    runner.setScheduleFireHooks({
      findThread: (id) => chat(id), // Empty: the prompt never went in.
      send: async () => chat('unused'),
      startOrchestration: (opts) => {
        starts += 1;
        if (starts === 1) {
          opts.onChatCreated?.('stuck-here');
          return stuck.promise;
        }
        return Promise.resolve(chat('second'));
      },
      discardChat: async (id) => {
        discarded.push(id);
      },
    });
    runner.armSchedules();
    await vi.advanceTimersByTimeAsync(runner.SCHEDULE_MIN_ARM_DELAY_MS);
    expect(starts).toBe(1);

    await vi.advanceTimersByTimeAsync(29 * 60_000);
    expect(store.getSchedule(schedule.id)?.pendingRun?.pid).toBe(process.pid);
    expect(store.getSchedule(schedule.id)?.runs).toHaveLength(0);

    // Past 30 minutes the fire is stale: claim released, a failed run recorded, its empty chat removed.
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    const expired = store.getSchedule(schedule.id)!;
    expect(expired.pendingRun).toBeNull();
    expect(expired.runs).toHaveLength(1);
    expect(expired.runs[0]).toMatchObject({ threadId: null, error: runner.INTERRUPTED_RUN_ERROR });
    expect(health.scheduleFailureStreak(expired)).toBe(1);
    expect(discarded).toEqual(['stuck-here']);

    // The job is free again: Run now fires.
    const again = await runner.fireSchedule(schedule.id);
    expect(starts).toBe(2);
    expect(again.lastThreadId).toBe('second');

    // The stale fire finishing late writes nothing.
    stuck.resolve(chat('stuck-here', { queue: ['late'] }));
    await vi.advanceTimersByTimeAsync(runner.SCHEDULE_MIN_ARM_DELAY_MS);
    const after = store.getSchedule(schedule.id)!;
    expect(after.runs).toHaveLength(2);
    expect(after.lastThreadId).toBe('second');
    expect(after.lastError).toBeNull();
    expect(after.pendingRun).toBeNull();
  });

  it('waits a full poll interval after a slow ticket poll that opened a workspace', async () => {
    const { store, runner } = await load();
    const { TICKET_ASSIGN_POLL_MS } = await import('../store/schedule-when.js');
    const { updateAdvancedSettings } = await import('../store/app-settings.js');
    updateAdvancedSettings({ ticketAssignOpensWorkspace: true });
    const ticket = (identifier: string) => ({
      source: 'linear' as const,
      identifier,
      title: identifier,
      url: '',
      projects: ['app'],
    });
    let tickets = [ticket('ENG-1')];
    runner.setTicketAssignHooks({
      list: async () => ({ tickets, failedPrefixes: [] }),
      workspaces: () => [{ name: 'app', path: '/repo' }],
      findExisting: () => false,
      // Opening the workspace takes 90 s, longer than the poll interval.
      open: async () => {
        vi.setSystemTime(new Date(Date.now() + 90_000));
        return { id: 'ws-2' };
      },
    });
    const schedule = store.createSchedule({
      name: 'Ticket assigned',
      prompt: '',
      when: { kind: 'ticket-assigned' },
      createdBy: 'ui',
    });
    await runner.fireSchedule(schedule.id); // Baseline.
    tickets = [...tickets, ticket('ENG-2')];
    const started = Date.now();
    const fired = await runner.fireSchedule(schedule.id);
    const finished = Date.now();
    expect(finished - started).toBe(90_000);
    expect(fired.lastThreadId).toBe('ws-2');
    expect(fired.pendingRun).toBeNull();
    // Spaced from the finish, not the start: the next poll is not already due.
    expect(new Date(fired.nextRunAt).getTime()).toBe(finished + TICKET_ASSIGN_POLL_MS);
  });

  it('clears the failure streak when a ticket poll succeeds quietly', async () => {
    const { store, runner } = await load();
    const health = await import('../store/schedule-health.js');
    const { updateAdvancedSettings } = await import('../store/app-settings.js');
    updateAdvancedSettings({ ticketAssignOpensWorkspace: true });
    runner.setTicketAssignHooks({
      list: async () => ({
        tickets: [{ source: 'linear' as const, identifier: 'ENG-1', title: 'Login', url: '', projects: [] }],
        failedPrefixes: [],
      }),
      workspaces: () => [],
      findExisting: () => false,
      open: async () => ({ id: 'ws' }),
    });
    const schedule = store.createSchedule({
      name: 'Ticket assigned',
      prompt: '',
      when: { kind: 'ticket-assigned' },
      createdBy: 'ui',
    });
    await runner.fireSchedule(schedule.id); // Baseline.
    for (let i = 0; i < 3; i += 1) store.recordScheduleRun(schedule.id, { lastError: 'Linear is down' });
    expect(health.scheduleNeedsAttention(store.getSchedule(schedule.id)!)).toBe(true);

    // Linear is back and nothing new is assigned: a quiet, successful poll.
    const after = await runner.fireSchedule(schedule.id);
    expect(health.scheduleFailureStreak(after)).toBe(0);
    expect(health.scheduleNeedsAttention(after)).toBe(false);
    expect(after.lastError).toBeNull();
    // A quiet poll with nothing to clear still writes no run row.
    const rows = after.runs.length;
    const quiet = await runner.fireSchedule(schedule.id);
    expect(quiet.runs).toHaveLength(rows);
  });
});

describe('schedule health', () => {
  it('counts failures back to the newest success and doubles the wait to 6 hours', async () => {
    const health = await import('../store/schedule-health.js');
    const runs = [
      { at: '2026-12-17T10:00:00.000Z', error: 'x' },
      { at: '2026-12-17T09:00:00.000Z', error: 'x' },
      { at: '2026-12-17T08:00:00.000Z', error: 'x' },
      { at: '2026-12-17T07:00:00.000Z' },
      { at: '2026-12-17T06:00:00.000Z', error: 'x' },
    ];
    expect(health.scheduleFailureStreak({ runs })).toBe(3);
    expect(health.scheduleNeedsAttention({ enabled: true, runs })).toBe(true);
    expect(health.scheduleNeedsAttention({ enabled: false, runs })).toBe(false);
    expect(health.scheduleBackoffMs(2)).toBe(0);
    expect(health.scheduleBackoffMs(3)).toBe(15 * 60_000);
    expect(health.scheduleBackoffMs(4)).toBe(30 * 60_000);
    expect(health.scheduleBackoffMs(40)).toBe(6 * 60 * 60_000);
    expect(
      health.scheduleAutoFireAt({ nextRunAt: '2026-12-17T10:01:00.000Z', runs }),
    ).toBe(new Date('2026-12-17T10:15:00.000Z').getTime());
    // A daily job's next run is already later than the back-off.
    expect(
      health.scheduleAutoFireAt({ nextRunAt: '2026-12-18T10:00:00.000Z', runs }),
    ).toBe(new Date('2026-12-18T10:00:00.000Z').getTime());
  });
});
