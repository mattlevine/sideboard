import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('schedule claim', () => {
  const prevData = process.env.SIDEBOARD_APP_DATA;
  let dataDir: string;

  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'sb-sched-claim-'));
    process.env.SIDEBOARD_APP_DATA = dataDir;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-17T07:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
    if (prevData === undefined) delete process.env.SIDEBOARD_APP_DATA;
    else process.env.SIDEBOARD_APP_DATA = prevData;
    rmSync(dataDir, { recursive: true, force: true });
    vi.resetModules();
  });

  async function setup() {
    const store = await import('./schedules.js');
    const claim = await import('./schedule-claim.js');
    const row = store.createSchedule({
      name: 'Daily',
      prompt: 'Go',
      when: { kind: 'weekly', days: [0, 1, 2, 3, 4, 5, 6], time: '08:00', tz: 'UTC' },
      createdBy: 'ui',
    });
    expect(row.nextRunAt).toBe('2026-12-17T08:00:00.000Z');
    return { store, claim, id: row.id };
  }

  it('moves a due fire that lands just before its occurrence past it, and recording keeps that', async () => {
    const { store, claim, id } = await setup();
    const firedAt = new Date('2026-12-17T07:59:59.100Z');
    const claimed = claim.claimScheduleRun(id, firedAt, process.pid, new Date('2026-12-17T08:00:00.000Z'));
    expect(claimed.nextRunAt).toBe('2026-12-18T08:00:00.000Z');
    const recorded = store.recordScheduleRun(id, { lastThreadId: 'c', firedAt });
    expect(recorded.nextRunAt).toBe('2026-12-18T08:00:00.000Z');
    expect(recorded.runs[0]?.at).toBe('2026-12-17T07:59:59.100Z');
  });

  it('leaves the next occurrence in place for a manual run just before it', async () => {
    const { store, claim, id } = await setup();
    const firedAt = new Date('2026-12-17T07:59:59.100Z');
    expect(claim.claimScheduleRun(id, firedAt).nextRunAt).toBe('2026-12-17T08:00:00.000Z');
    expect(store.recordScheduleRun(id, { firedAt }).nextRunAt).toBe('2026-12-17T08:00:00.000Z');
  });

  it('never moves a clock job back before an occurrence an earlier claim moved past', async () => {
    const { store, claim, id } = await setup();
    const due = new Date('2026-12-17T08:00:00.000Z');
    claim.claimScheduleRun(id, new Date('2026-12-17T07:59:59.100Z'), process.pid, due);
    store.recordScheduleRun(id, { firedAt: new Date('2026-12-17T07:59:59.100Z') });
    // Run now a moment later, still before 08:00 by the clock.
    const manual = claim.claimScheduleRun(id, new Date('2026-12-17T07:59:59.500Z'));
    expect(manual.nextRunAt).toBe('2026-12-18T08:00:00.000Z');
    expect(store.recordScheduleRun(id, { firedAt: new Date('2026-12-17T07:59:59.500Z') }).nextRunAt).toBe(
      '2026-12-18T08:00:00.000Z',
    );
  });

  it('restarts an interval job from a manual run', async () => {
    const store = await import('./schedules.js');
    const claim = await import('./schedule-claim.js');
    const row = store.createSchedule({ prompt: 'Poll', when: { kind: 'every', every: '1h' }, createdBy: 'ui' });
    expect(row.nextRunAt).toBe('2026-12-17T08:00:00.000Z');
    const manual = claim.claimScheduleRun(row.id, new Date('2026-12-17T07:30:00.000Z'));
    expect(manual.nextRunAt).toBe('2026-12-17T08:30:00.000Z');
  });

  it('computes from the fire time when the due fire is late', async () => {
    const { claim, id } = await setup();
    const claimed = claim.claimScheduleRun(
      id,
      new Date('2026-12-19T09:00:00.000Z'),
      process.pid,
      new Date('2026-12-17T08:00:00.000Z'),
    );
    expect(claimed.nextRunAt).toBe('2026-12-20T08:00:00.000Z');
  });
});
