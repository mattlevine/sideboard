import { describe, expect, it } from 'vitest';
import { LEAD_TIMES, type LeadCommand, type LeadStopReason } from '../lead/wire.js';
import { HostLead, type LeadFile, type LeadRecord } from './host-lead.js';

const MIN = 60_000;
const WS = 'a'.repeat(32);
const OTHER = 'b'.repeat(32);

function lease(opts: { takeover?: boolean; blocker?: () => string | null; file?: LeadFile | null } = {}) {
  let saved: LeadFile | null = opts.file ?? null;
  const taken: Array<{ id: string; record: LeadRecord; onDisk: LeadRecord | undefined }> = [];
  const make = () =>
    new HostLead({
      load: () => (saved ? structuredClone(saved) : null),
      save: (file) => void (saved = structuredClone(file)),
      takeover: opts.takeover === false ? null : { blocker: opts.blocker ?? (() => null), take: (id, record) => void taken.push({ id, record, onDisk: saved?.workspaces[id] }) },
      times: LEAD_TIMES,
      now: () => 42,
      audit: () => {},
    });
  let lead = make();
  let seq = 0;
  const say = (claim: { armed?: number; running?: string[] } = {}, stopped?: LeadStopReason, at = ++seq) => {
    const workspaces = [{ id: WS, running: claim.running ?? ['c1'], ...(claim.armed ? { armed: claim.armed } : {}) }];
    const command: LeadCommand = stopped ? { type: 'lead-stopped', reason: stopped, boot: 'b1', seq: at, workspaces } : { type: 'lead-beat', boot: 'b1', seq: at, workspaces };
    return lead.hear(command)!;
  };
  return { say, taken, tick: (ms: number, live = true) => lead.tick(ms, live), restart: () => (lead = make()), leader: () => lead.leaderOf(WS), heard: (c: LeadCommand) => lead.hear(c) };
}

describe('F11: the cloud host’s side of who leads', () => {
  it('takes a fenced workspace after five minutes of silence and not before, on a new number saved first', () => {
    const t = lease();
    expect(t.say()).toEqual([{ id: WS, epoch: 1, leader: 'mac', armable: true }]);
    t.say({ armed: 1 });
    t.tick(5 * MIN - 1);
    expect(t.taken).toEqual([]);
    t.tick(1);
    expect(t.taken).toHaveLength(1);
    expect(t.taken[0]!.record).toMatchObject({ epoch: 2, leader: 'cloud', running: ['c1'] });
    expect(t.taken[0]!.onDisk).toMatchObject({ epoch: 2, leader: 'cloud' });
    // The Mac returns: it is told, and arming on any number changes nothing.
    expect(t.say({ armed: 1 })).toEqual([{ id: WS, epoch: 2, leader: 'cloud', armable: false, since: 42 }]);
    t.tick(10 * MIN);
    expect(t.taken).toHaveLength(1);
  });

  it('never takes what the Mac does not say it fences on the current number', () => {
    for (const claim of [{}, { armed: 2 }]) {
      const t = lease();
      t.say(claim);
      t.tick(60 * MIN);
      expect(t.taken).toEqual([]);
      expect(t.leader()).toBe('mac');
    }
  });

  it('takes nothing while it is cut off itself, and starts counting again after', () => {
    const t = lease();
    t.say({ armed: 1 });
    t.tick(4 * MIN);
    t.tick(10 * MIN, false);
    t.tick(5 * MIN - 1);
    expect(t.taken).toEqual([]);
    t.tick(1);
    expect(t.taken).toHaveLength(1);
  });

  it('continues sooner after a sleep or a restart, at once after a quit, and only until the Mac is heard again', () => {
    for (const [reason, after] of [['sleep', 2 * MIN], ['restart', 2 * MIN], ['quit', 0]] as const) {
      const t = lease();
      t.say({ armed: 1 }, reason);
      if (after) t.tick(after - 1);
      expect(t.taken).toEqual([]);
      t.tick(1);
      expect(t.taken).toHaveLength(1);
    }
    const back = lease();
    back.say({ armed: 1 }, 'sleep');
    back.say({ armed: 1 });
    back.tick(3 * MIN);
    expect(back.taken).toEqual([]);
  });

  it('does not take a late message as news of the Mac', () => {
    const t = lease();
    t.say({ armed: 1 }, undefined, 5);
    t.tick(4 * MIN);
    t.say({ armed: 1 }, undefined, 4);
    t.tick(MIN);
    expect(t.taken).toHaveLength(1);
  });

  it('keeps the lease across a restart, and counts silence from then', () => {
    const t = lease();
    t.say({ armed: 1 });
    t.tick(4 * MIN);
    t.restart();
    t.tick(5 * MIN - 1);
    expect(t.taken).toEqual([]);
    t.tick(1);
    expect(t.taken).toHaveLength(1);
  });

  it('leaves a workspace with nothing running, and one it cannot continue', () => {
    const idle = lease();
    idle.say({ armed: 1, running: [] });
    idle.tick(60 * MIN);
    expect(idle.taken).toEqual([]);

    let why: string | null = null;
    const blocked = lease({ blocker: () => why });
    blocked.say({ armed: 1 });
    why = 'sign in to Claude for your cloud';
    blocked.tick(5 * MIN);
    expect(blocked.taken).toEqual([]);
    expect(blocked.say({ armed: 1 })[0]).toMatchObject({ armable: false, why });

    expect(lease({ takeover: false }).say({ armed: 1 })[0]).toMatchObject({ armable: false });
  });

  it('drops the claim on a workspace that left the Mac’s list, and refuses a malformed message', () => {
    const t = lease();
    t.say({ armed: 1 });
    t.heard({ type: 'lead-beat', boot: 'b1', seq: 100, workspaces: [{ id: OTHER, running: [] }] });
    t.tick(60 * MIN);
    expect(t.taken).toEqual([]);
    expect(t.heard({ type: 'lead-beat', boot: 'b1', seq: 101, workspaces: [{ id: 'nope', running: [] }] })).toBeNull();
  });

  it('never starts a workspace’s number over, and an empty list disarms nothing', () => {
    const file: LeadFile = { v: 1, boot: '', seq: 0, workspaces: { [WS]: { epoch: 4, leader: 'mac', armed: false, running: [] } } };
    const t = lease({ file });
    expect(t.say()[0]).toMatchObject({ epoch: 4 });
    t.heard({ type: 'lead-beat', boot: 'b1', seq: 100, workspaces: [{ id: OTHER, running: [] }] });
    t.restart();
    expect(t.say({}, undefined, 101)[0]).toMatchObject({ epoch: 4 });

    t.say({ armed: 4 }, undefined, 102);
    t.heard({ type: 'lead-beat', boot: 'b1', seq: 103, workspaces: [] });
    t.tick(5 * MIN);
    expect(t.taken).toHaveLength(1);
    expect(t.taken[0]!.record).toMatchObject({ epoch: 5 });
  });

  it('tries a takeover that failed again, says why meanwhile, and after a restart, until the chats are going', async () => {
    let saved: LeadFile | null = null;
    let fail = true;
    let takes = 0;
    const make = () =>
      new HostLead({
        load: () => (saved ? structuredClone(saved) : null),
        save: (file) => void (saved = structuredClone(file)),
        takeover: {
          blocker: () => null,
          take: () => {
            takes += 1;
            return fail ? Promise.reject(new Error('Fly did not answer')) : Promise.resolve();
          },
        },
        times: LEAD_TIMES,
        now: () => 42,
        audit: () => {},
      });
    const settle = () => new Promise((r) => setImmediate(r));
    const beat = (seq: number): LeadCommand => ({ type: 'lead-beat', boot: 'b1', seq, workspaces: [{ id: WS, running: ['c1'], armed: 1 }] });
    let lead = make();
    lead.hear(beat(1));
    lead.hear(beat(2));
    lead.tick(5 * MIN, true);
    await settle();
    // The Mac returns meanwhile: it is told why nothing runs, and the host goes on trying.
    expect(lead.hear(beat(3))![0]).toMatchObject({ leader: 'cloud', why: 'Fly did not answer' });
    lead.tick(29_000, true);
    expect(takes).toBe(1);
    lead.tick(1_000, true);
    await settle();
    expect(takes).toBe(2);
    fail = false;
    lead = make();
    lead.tick(1_000, false);
    expect(takes).toBe(2);
    lead.tick(1_000, true);
    await settle();
    expect(takes).toBe(3);
    lead.tick(60_000, true);
    expect(takes).toBe(3);
    expect(lead.hear(beat(4))![0]).not.toHaveProperty('why');
  });
});
