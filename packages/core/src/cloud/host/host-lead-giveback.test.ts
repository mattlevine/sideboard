import { describe, expect, it } from 'vitest';
import { LEAD_TIMES, type LeadClaim } from '../lead/wire.js';
import { HostLead, TakeoverRefused, type LeadFile, type TakeoverProgress } from './host-lead.js';

const MIN = 60_000;
const [A, B] = ['a'.repeat(32), 'b'.repeat(32)];
const settle = () => new Promise((resolve) => setImmediate(resolve));

function lease(take: (progress: TakeoverProgress) => Promise<void> = () => Promise.resolve()) {
  let saved: LeadFile | null = null;
  let room: string | null = null;
  const asked: { id: string; ahead: number }[] = [];
  const released: string[] = [];
  const audited: { event: string; data: Record<string, string | number | boolean> }[] = [];
  let takes = 0;
  const lead = new HostLead({
    load: () => null,
    save: (file) => void (saved = structuredClone(file)),
    takeover: {
      blocker: (id, running, ahead) => (asked.push({ id, ahead }), running.length ? room : null),
      take: (_id, _record, progress) => (takes++, take(progress)),
      release: (target) => void released.push(target),
    },
    times: LEAD_TIMES,
    now: () => 42,
    audit: (event, data) => void audited.push({ event, data }),
  });
  let seq = 0;
  const say = (workspaces: LeadClaim[]) => lead.hear({ type: 'lead-beat', boot: 'b1', seq: ++seq, workspaces })!;
  const claim = (id: string, armed?: number): LeadClaim => ({ id, running: ['c1'], ...(armed ? { armed } : {}) });
  return { lead, say, claim, asked, released, audited, saved: () => saved!.workspaces[A]!, takes: () => takes, setRoom: (why: string | null) => void (room = why) };
}

/** Armed, then silent long enough for the takeover to start and end. */
async function drop(t: ReturnType<typeof lease>) {
  t.say([t.claim(A)]);
  t.say([t.claim(A, 1)]);
  t.lead.tick(5 * MIN, true);
  await settle();
}

describe('F11: a takeover that cannot happen', () => {
  it('gives the Mac the lead back on a new number, says why, and lets its paused turns go on', async () => {
    const t = lease(async (progress) => {
      progress.made('ws_made');
      throw new TakeoverRefused('the files could not be applied');
    });
    await drop(t);
    expect(t.saved()).toMatchObject({ epoch: 3, leader: 'mac', armed: false });
    expect(t.released).toEqual(['ws_made']);
    expect(t.say([t.claim(A, 1)])).toEqual([
      { id: A, epoch: 3, leader: 'mac', armable: true, resume: 1, failed: { why: 'the files could not be applied', chats: ['c1'] } },
    ]);
    // It fences on the new number: what came of the takeover is heard, and not said again.
    expect(t.say([t.claim(A, 3)])).toEqual([{ id: A, epoch: 3, leader: 'mac', armable: true }]);
  });

  it('writes why in the audit log, where it can still be read once the Mac has heard it', async () => {
    const t = lease(async () => {
      throw new TakeoverRefused('the files could not be applied');
    });
    await drop(t);
    expect(t.audited.filter((a) => a.event !== 'lead-taken')).toEqual([
      { event: 'lead-continue-failed', data: { chats: 1, why: 'the files could not be applied' } },
      { event: 'lead-given-back', data: { chats: 1, why: 'the files could not be applied' } },
    ]);
  });

  it('keeps its place in line when what stopped it is something the host can see, and goes when that clears', async () => {
    let fail = true;
    const t = lease(async () => {
      if (!fail) return;
      t.setRoom('2 cloud workspaces are already running');
      throw new TakeoverRefused('2 cloud workspaces are already running');
    });
    await drop(t);
    expect(t.saved()).toMatchObject({ epoch: 3, leader: 'mac', armed: true });
    t.lead.tick(10 * MIN, true);
    expect(t.takes()).toBe(1);
    fail = false;
    t.setRoom(null);
    t.lead.tick(1000, true);
    await settle();
    expect(t.takes()).toBe(2);
    expect(t.saved()).toMatchObject({ epoch: 4, leader: 'cloud', continued: true });
    expect(t.saved().resume).toBeUndefined();
  });

  it('tries a few times what may pass before giving it back', async () => {
    const t = lease(() => Promise.reject(new Error('Fly did not answer')));
    await drop(t);
    for (let i = 0; i < 4; i++) {
      expect(t.saved().leader).toBe('cloud');
      t.lead.tick(10 * MIN, true);
      await settle();
    }
    expect(t.takes()).toBe(5);
    expect(t.saved()).toMatchObject({ leader: 'mac', failed: { why: 'Fly did not answer' } });
  });

  it('never gives back on its own word once something may have been told to run there', async () => {
    const t = lease((progress) => {
      progress.sent(true);
      return Promise.reject(new Error('no answer from the workspace'));
    });
    await drop(t);
    for (let i = 0; i < 8; i++) {
      t.lead.tick(10 * MIN, true);
      await settle();
    }
    expect(t.takes()).toBe(9);
    expect(t.saved()).toMatchObject({ leader: 'cloud', epoch: 2, problem: 'no answer from the workspace' });
  });

  it('asks for room with the others that will want it first', () => {
    const t = lease();
    t.say([t.claim(A), t.claim(B)]);
    t.say([t.claim(A, 1), t.claim(B)]);
    t.asked.length = 0;
    t.say([t.claim(A, 1), t.claim(B, 1)]);
    expect(t.asked.find((q) => q.id === B)!.ahead).toBe(1);
  });
});
