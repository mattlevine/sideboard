/** F17: what the Mac does around one claim, with its links as stand-ins (docs/system/cloud-automations-claims.md). */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GateAnswer } from '../../orchestrator/schedule-gate.js';
import { MacAutomationBeat } from './mac-beat.js';
import type { AutomationGrant } from './types.js';
import type { AutomationReply } from './wire.js';

const ID = 'automation';

let dir: string;
let beat: MacAutomationBeat;

beforeEach(() => {
  vi.useFakeTimers();
  dir = mkdtempSync(join(tmpdir(), 'sb-mac-beat-'));
});

afterEach(() => {
  beat.stop();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function mac(opts: { safe?: boolean; listed?: boolean } = {}) {
  const claims: Array<{ run: string; answer: (reply: AutomationReply) => void }> = [];
  const changed = vi.fn();
  const session = { listed: opts.listed ?? true };
  const grant = { id: ID, when: { kind: 'every', every: '5m' }, safeToRunTwice: opts.safe ?? true } as AutomationGrant;
  const due = Date.now();
  const granted: AutomationReply = { automations: [{ id: ID, due: due + 300_000, in: 300_000, holder: 'mac' }], runs: [], claim: { granted: true } };
  beat = new MacAutomationBeat({
    dir: () => dir,
    grants: () => [grant],
    host: () => 'entry',
    session: () => session,
    request: (message) => {
      if (message.type !== 'automation-claim') return Promise.resolve({ automations: [{ id: ID, due, in: due - Date.now(), holder: null }], runs: [] });
      return new Promise((answer) => claims.push({ run: String(message.run), answer }));
    },
    hostGone: () => false,
    confirmGone: async () => false,
    changed,
    stopRuns: () => undefined,
    now: () => ({ wall: Date.now(), mono: Date.now() }),
  });
  beat.start();
  const claim = async () => {
    const out: { answer?: GateAnswer } = {};
    void beat.claim(ID, { manual: false }).then((answer) => (out.answer = answer));
    await vi.advanceTimersByTimeAsync(1000);
    return out;
  };
  return { claim, claims, granted, changed, session };
}

describe('F17: a sleep since the claim began', () => {
  it('starts nothing when the Mac said it would sleep, though the host grants', async () => {
    const m = mac();
    const out = await m.claim();
    const told = beat.sleep();
    m.claims[0]!.answer(m.granted);
    await vi.advanceTimersByTimeAsync(5000);
    await told;
    expect(out.answer).toBeDefined();
    expect(out.answer!.run).toBeUndefined();
  });

  it('starts nothing after a sleep nobody was told of', async () => {
    const m = mac();
    const out = await m.claim();
    vi.setSystemTime(Date.now() + 10 * 60_000);
    m.claims[0]!.answer(m.granted);
    await vi.advanceTimersByTimeAsync(0);
    expect(out.answer!.run).toBeUndefined();
  });

  it('starts nothing on no answer either, however safe it is to run twice', async () => {
    const m = mac({ safe: true });
    const out = await m.claim();
    void beat.sleep();
    void beat.wake();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(out.answer!.run).toBeUndefined();
  });
});

describe('F17: a sleep notice with no resume after it', () => {
  it('holds back a due run, and not Run now', async () => {
    const m = mac({ safe: false });
    await m.claim();
    m.claims.splice(0).forEach((c) => c.answer(m.granted));
    await vi.advanceTimersByTimeAsync(0);
    await beat.sleep();
    await m.claim();
    expect(m.claims).toEqual([]);
    const out: { answer?: GateAnswer } = {};
    void beat.claim(ID, { manual: true }).then((answer) => (out.answer = answer));
    await vi.advanceTimersByTimeAsync(1000);
    m.claims[0]!.answer(m.granted);
    await vi.advanceTimersByTimeAsync(0);
    expect(out.answer!.run).toBeDefined();
  });
});

describe('F17: one run id for one occurrence', () => {
  it('asks again under the same id until it is answered', async () => {
    const m = mac({ safe: false });
    await m.claim();
    await vi.advanceTimersByTimeAsync(45_000);
    await m.claim();
    expect(m.claims).toHaveLength(2);
    expect(m.claims[1]!.run).toBe(m.claims[0]!.run);
  });
});

describe('F17: a Mac no host has listed the feature to', () => {
  it('sets no timers again, after a sleep, a wake or being forgotten', async () => {
    const m = mac({ listed: false });
    await vi.advanceTimersByTimeAsync(2000);
    void beat.sleep();
    void beat.wake();
    vi.setSystemTime(Date.now() + 10 * 60_000);
    await vi.advanceTimersByTimeAsync(2000);
    beat.forgot();
    expect(m.changed).not.toHaveBeenCalled();
    m.session.listed = true;
    await vi.advanceTimersByTimeAsync(2000);
    void beat.wake();
    expect(m.changed).toHaveBeenCalled();
  });
});
