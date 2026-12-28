import { describe, expect, it } from 'vitest';
import { LEAD_TIMES } from '../lead/wire.js';
import { HostLead, TakeoverRefused, type TakeoverProgress } from './host-lead.js';

const MIN = 60_000;
const A = 'a'.repeat(32);
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** The lease of one idle workspace, with a message left for chat c1. */
function lease(take: (progress: TakeoverProgress) => Promise<void> = async (p) => p.made('ws_made')) {
  let room: string | null = null;
  let waiting = ['c1'];
  let sends = true;
  const log: string[] = [];
  const lead = new HostLead({
    load: () => null,
    save: () => undefined,
    takeover: {
      blocker: (_id, chats) => (chats.length ? room : null),
      take: (_id, record, progress) => (log.push(`take ${record.asked?.join()}`), take(progress)),
      asks: {
        chats: () => waiting,
        claim: (_id, chats) => void log.push(`claim ${chats.join()}`),
        release: () => void log.push('release'),
        claimed: () => [],
        deliver: async (_id, target) => (log.push(`deliver ${target}`), sends),
      },
    },
    times: LEAD_TIMES,
    now: () => 42,
    audit: () => undefined,
  });
  let seq = 0;
  const beat = (ready = true) => lead.hear({ type: 'lead-beat', boot: 'b', seq: ++seq, workspaces: [{ id: A, running: [], armed: lead.record(A)?.epoch ?? 1, ...(ready ? { ready: true } : {}) }] });
  /** Said twice: the first makes the record, the second says it is fenced. */
  const armed = (ready = true) => (beat(ready), beat(ready));
  return { lead, armed, beat, log, setRoom: (why: string | null) => void (room = why), setWaiting: (chats: string[]) => void (waiting = chats), setSends: (ok: boolean) => void (sends = ok) };
}

describe('an idle workspace with a message waiting', () => {
  it('is taken only once the Mac has been silent its full time, then sent what waits', async () => {
    const t = lease();
    t.armed();
    t.lead.tick(4 * MIN, true);
    expect(t.log).toEqual([]);
    t.lead.tick(MIN, true);
    await settle();
    expect(t.log).toEqual(['claim c1', 'take c1']);
    expect(t.lead.record(A)).toMatchObject({ leader: 'cloud', epoch: 2, continued: true });
    t.lead.tick(1000, true);
    await settle();
    expect(t.log.slice(2)).toEqual(['deliver ws_made']);
  });

  it('is left alone without a message, without the Mac’s word on its copy, and by a host that was cut off', () => {
    const quiet = lease();
    quiet.setWaiting([]);
    quiet.armed();
    quiet.lead.tick(10 * MIN, true);
    const stale = lease();
    stale.armed(false);
    stale.lead.tick(10 * MIN, true);
    const cut = lease();
    cut.armed();
    cut.lead.tick(10 * MIN, false);
    expect([...quiet.log, ...stale.log, ...cut.log]).toEqual([]);
  });

  it('gives what did not run back to the Mac when the takeover cannot be done', async () => {
    const t = lease(async () => {
      throw new TakeoverRefused('the files could not be applied');
    });
    t.armed();
    t.lead.tick(5 * MIN, true);
    await settle();
    expect(t.log).toEqual(['claim c1', 'take c1', 'release']);
    expect(t.lead.record(A)).toMatchObject({ leader: 'mac', epoch: 3, armed: false, failed: { why: 'the files could not be applied', chats: ['c1'] } });
    expect(t.lead.blockerFor(A, ['c1'])).toBe('the files could not be applied');
    t.lead.tick(10 * MIN, true);
    expect(t.log).toHaveLength(3);
  });

  it('tries a send again a while later, and sends nothing more while the work is being returned', async () => {
    const t = lease();
    t.setSends(false);
    t.armed();
    t.lead.tick(5 * MIN, true);
    await settle();
    const sends = () => t.log.filter((l) => l.startsWith('deliver')).length;
    t.lead.tick(1000, true);
    expect(t.lead.busy(A)).toBe(true);
    await settle();
    expect(t.lead.busy(A)).toBe(false);
    t.lead.tick(1000, true);
    expect(sends()).toBe(1);
    t.lead.tick(31_000, true);
    await settle();
    expect(sends()).toBe(2);

    // The Mac is back and takes the work back: nothing new is sent to it.
    t.setSends(true);
    t.beat();
    t.lead.defer(A);
    t.lead.tick(31_000, true);
    expect(sends()).toBe(2);
    t.lead.handBack(A, 2);
    expect(t.log.at(-1)).toBe('release');
    t.lead.tick(31_000, true);
    expect(sends()).toBe(2);
  });
});
