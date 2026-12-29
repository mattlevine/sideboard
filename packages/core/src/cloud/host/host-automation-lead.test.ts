/** F17: the cloud host's claims on a clock of its own (docs/system/cloud-automations-claims.md). */
import { describe, expect, it } from 'vitest';
import { zonedWhen } from '../automation/schedule-zone.js';
import type { AutomationGrant, AutomationOccurrence } from '../automation/types.js';
import type { AutomationRunReport } from '../automation/wire.js';
import { HostAutomationLead } from './host-automation-lead.js';

const MIN = 60_000;
/** A Monday. */
const T0 = Date.UTC(2027, 0, 4, 12, 0, 0);
const ID = 'automation';

/** A cloud run starts a turn of the event loop after its claim is written. */
const started = () => new Promise<void>((resolve) => void setImmediate(resolve));

const grant = (when: AutomationGrant['when'], id = ID) => ({ id, when, safeToRunTwice: false }) as AutomationGrant;

function host(list: () => AutomationGrant[]) {
  let now = T0;
  let seq = 0;
  const fired: AutomationOccurrence[] = [];
  const audited: string[] = [];
  const lead = new HostAutomationLead({
    grants: list,
    load: () => null,
    save: () => undefined,
    run: async (occurrence) => {
      fired.push(occurrence);
      return { attempts: [], notifications: [], quiet: true, counted: true, refused: [], state: null };
    },
    now: () => now,
    audit: (event) => audited.push(event),
  });
  const beat = (runs: AutomationRunReport[] = []) => lead.hear({ type: 'automation-beat', boot: 'b', seq: ++seq, runs })!;
  return {
    lead,
    fired,
    audited,
    beat,
    claim: (due: number | null, run = 'run-1', id = ID) => lead.claim({ type: 'automation-claim', boot: 'b', seq: ++seq, run, id, due })!,
    /** The clock goes on, the Mac's beats with it unless `silent`. */
    pass: (ms: number, opts: { silent?: boolean; runs?: AutomationRunReport[] } = {}) => {
      for (let at = 0; at < ms; at += 15_000) {
        now += 15_000;
        if (!opts.silent) beat(opts.runs);
        lead.tick(15_000, true, true);
      }
    },
    now: () => now,
  };
}

describe('F17: a clock schedule’s time zone', () => {
  it.each([
    ['weekly', { kind: 'weekly', days: [1], time: '09:00' }],
    ['cron', { kind: 'cron', expr: '0 9 * * *' }],
  ] as const)('computes a %s time in the Mac’s zone, not the host’s', (_kind, when) => {
    const h = host(() => [grant(zonedWhen(when, 'America/Chicago'))]);
    expect(h.beat().automations).toEqual([expect.objectContaining({ id: ID, due: Date.UTC(2027, 0, 4, 15, 0) })]);
  });

  it.each([undefined, 'Nowhere/Here'])('computes nothing and fires nothing with the zone %s', async (tz) => {
    const h = host(() => [grant({ kind: 'cron', expr: '*/5 * * * *', ...(tz ? { tz } : {}) })]);
    expect(h.beat().automations).toEqual([]);
    h.pass(60 * MIN, { silent: true });
    await started();
    expect(h.fired).toEqual([]);
    expect(h.audited.filter((event) => event === 'automation-no-time-zone')).toHaveLength(1);
  });

  it('fills a missing zone and leaves the rest alone', () => {
    expect(zonedWhen({ kind: 'cron', expr: '0 9 * * *' }, 'Europe/Paris')).toEqual({ kind: 'cron', expr: '0 9 * * *', tz: 'Europe/Paris' });
    expect(zonedWhen({ kind: 'cron', expr: '0 9 * * *', tz: 'UTC' }, 'Europe/Paris')).toMatchObject({ tz: 'UTC' });
    expect(zonedWhen({ kind: 'every', every: '5m' }, 'Europe/Paris')).toEqual({ kind: 'every', every: '5m' });
  });
});

describe('F17: a claim the host cannot read into', () => {
  it('answers without a claim while its list is unreadable, and keeps what it knew', () => {
    let readable = true;
    const h = host(() => {
      if (!readable) throw new Error('unreadable');
      return [grant({ kind: 'every', every: '5m' })];
    });
    h.beat();
    h.pass(5 * MIN);
    readable = false;
    expect(h.claim(T0 + 5 * MIN).claim).toBeUndefined();
    expect(h.beat().automations).toEqual([expect.objectContaining({ id: ID, due: T0 + 5 * MIN })]);
  });

  it('grants the Mac an automation removed since, whose earlier claim ran out', () => {
    let listed = true;
    const h = host(() => (listed ? [grant({ kind: 'every', every: '5m' })] : []));
    h.beat();
    h.pass(5 * MIN);
    h.claim(T0 + 5 * MIN);
    h.pass(MIN / 4, { runs: [{ run: 'run-1', id: ID, due: T0 + 5 * MIN, ago: 0 }] });
    listed = false;
    h.pass(30 * MIN, { runs: [{ run: 'run-1', id: ID, due: T0 + 5 * MIN, ago: 0 }] });
    expect(h.claim(T0 + 10 * MIN, 'run-2').claim).toEqual({ granted: true });
  });
});

describe('F17: a Mac that was busy, or lost an answer', () => {
  it('counts the two minutes from when the Mac’s run ended', async () => {
    const h = host(() => [grant({ kind: 'every', every: '5m' })]);
    h.beat();
    h.pass(5 * MIN);
    h.claim(T0 + 5 * MIN);
    const going: AutomationRunReport = { run: 'run-1', id: ID, due: T0 + 5 * MIN, ago: 0 };
    h.pass(8 * MIN, { runs: [going] });
    h.beat([{ ...going, end: 'counted' }]);
    h.pass(2 * MIN - 15_000);
    await started();
    expect(h.fired).toEqual([]);
    h.pass(30_000);
    await started();
    expect(h.fired).toEqual([{ id: ID, due: T0 + 10 * MIN }]);
  });

  it('keeps a claim the Mac asks again for, past a beat sent before it had the answer', async () => {
    const h = host(() => [grant({ kind: 'every', every: '5m' })]);
    h.beat();
    h.pass(5 * MIN);
    h.claim(T0 + 5 * MIN);
    h.pass(75_000, { silent: true });
    expect(h.claim(T0 + 5 * MIN).claim).toEqual({ granted: true });
    h.beat();
    h.lead.tick(1000, true, true);
    await started();
    expect(h.fired).toEqual([]);
  });

  it('takes it for the cloud when the Mac still has not started it two minutes on', async () => {
    const h = host(() => [grant({ kind: 'every', every: '5m' })]);
    h.beat();
    h.pass(5 * MIN);
    h.claim(T0 + 5 * MIN);
    h.pass(2 * MIN, { silent: true });
    expect(h.claim(T0 + 5 * MIN).claim).toEqual({ granted: false, why: 'taken' });
    h.lead.tick(1000, true, true);
    await started();
    expect(h.fired).toEqual([{ id: ID, due: T0 + 5 * MIN }]);
  });
});
