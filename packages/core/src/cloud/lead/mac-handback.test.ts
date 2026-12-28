import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { STILL_WORKING } from '../handback-wire.js';
import { MacHandback, type HandbackIO, type HandbackJob } from './mac-handback.js';

/** F11: what the Mac keeps of a return that has not happened, with the host's answers stood in for. */

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function back() {
  const dir = mkdtempSync(join(tmpdir(), 'mac-handback-'));
  dirs.push(dir);
  /** Each question waits here for the test to answer it. */
  const asked: Array<(why: string) => void> = [];
  const io = {
    dir: () => dir,
    request: (command: { rid: string }) => new Promise((resolve) => asked.push((why) => resolve({ type: 'lead-handback', rid: command.rid, state: 'waiting', why }))),
    changed: () => undefined,
  } as unknown as HandbackIO;
  const handback = new MacHandback(io);
  const path = join(dir, 'checkout');
  const job: HandbackJob = { path, workspaceId: 'a'.repeat(32), epoch: 2, kept: false, since: null };
  /** One try, answered with `why`; `during` looks while the question is out. */
  const tried = async (why: string, more: Partial<HandbackJob> = {}, during?: () => void) => {
    const run = handback.offer({ ...job, ...more });
    await new Promise((r) => setTimeout(r, 0));
    during?.();
    asked.shift()!(why);
    await run;
  };
  return { handback, path, tried };
}

describe('F11: a return that has not happened', () => {
  it('keeps a failed Stop, and why, through later "still working" answers', async () => {
    const t = back();
    await t.tried(STILL_WORKING);
    expect(t.handback.stuck(t.path)).toBe(false);
    await t.tried('your cloud workspace did not start', { now: true });
    expect(t.handback.stuck(t.path)).toBe(true);
    await t.tried(STILL_WORKING, {}, () => {
      // Nothing comes and goes while it asks again.
      expect(t.handback.stuck(t.path)).toBe(true);
      expect(t.handback.why(t.path)).toBe('your cloud workspace did not start');
    });
    expect(t.handback.stuck(t.path)).toBe(true);
    expect(t.handback.working(t.path)).toBe(false);
    expect(t.handback.why(t.path)).toBe('your cloud workspace did not start');
  });

  it('says the cloud is still working once the person goes on without it', async () => {
    const t = back();
    await t.tried(STILL_WORKING, { now: true });
    await t.tried(STILL_WORKING, { kept: true });
    expect(t.handback.working(t.path)).toBe(true);
    expect(t.handback.why(t.path)).toBe(STILL_WORKING);
  });

  it('offers to go on when the cloud could not even be asked, until it answers', async () => {
    const t = back();
    t.handback.unreached(t.path);
    expect(t.handback.stuck(t.path)).toBe(true);
    expect(t.handback.why(t.path)).toBe('this Mac can’t reach your cloud');
    await t.tried(STILL_WORKING);
    expect(t.handback.stuck(t.path)).toBe(false);
  });
});
