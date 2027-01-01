/**
 * F17: prompt automations in the cloud host's claims (docs/system/cloud-automations-prompts.md):
 * the host's seam, a restart during a run, and a Mac that does not claim them.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { claimedPrompt } from '../automation/prompt-spec.js';
import { PROMPT_AUTOMATIONS_FEATURE } from '../automation/prompt-types.js';
import { AUTOMATIONS_FEATURE, type AutomationRunResult, type ClaimedAutomation } from '../automation/types.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';
import { HostAutomationLead, type AutomationClaimsFile, type AutomationOutcome, type HostAutomationOptions } from './host-automation-lead.js';
import { automationLeadOf, handleAutomationOp, welcomeFeatures, type HostPromptAutomations } from './host-automation-wiring.js';
import { shippedHostLists } from './host-options.js';

/** Stands for the mirror's word that a Mac is connected, which the stand-in host has no way to give. */
const mac = vi.hoisted(() => ({ online: false }));
vi.mock('./host-mirror-ops.js', async (original) => ({ ...(await original<typeof import('./host-mirror-ops.js')>()), ownerMacOnline: () => mac.online }));

const MIN = 60_000;
const T0 = Date.UTC(2027, 0, 4, 12, 0, 0);
const every = { kind: 'every', every: '5m' } as const;
const DONE: AutomationRunResult = { attempts: [], notifications: [], quiet: true, counted: true, refused: [], state: null };

const turn = () => new Promise<void>((resolve) => void setImmediate(resolve));

const dirs: string[] = [];
afterEach(() => {
  mac.online = false;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A lead on a clock of its own. `file` survives, as the host's disk does over a restart. */
function leadOn(options: Partial<HostAutomationOptions> = {}, disk: { file: AutomationClaimsFile | null } = { file: null }, clock = { now: T0 }) {
  let seq = 0;
  const ended: AutomationOutcome[] = [];
  const fired: string[] = [];
  const lead = new HostAutomationLead({
    grants: () => [claimedPrompt({ id: 'p1', when: every })],
    load: () => (disk.file ? (JSON.parse(JSON.stringify(disk.file)) as AutomationClaimsFile) : null),
    save: (file) => void (disk.file = JSON.parse(JSON.stringify(file)) as AutomationClaimsFile),
    run: (_occurrence, run) => {
      fired.push(run);
      return new Promise<AutomationRunResult>(() => undefined);
    },
    ended: (outcome) => ended.push(outcome),
    now: () => clock.now,
    audit: () => undefined,
    ...options,
  });
  const pass = (ms: number) => {
    for (let at = 0; at < ms; at += 15_000) {
      clock.now += 15_000;
      lead.tick(15_000, true, true);
    }
  };
  const beat = (prompts: boolean) => lead.hear({ type: 'automation-beat', boot: 'b', seq: ++seq, runs: [], ...(prompts ? { prompts: true } : {}) });
  const claim = (due: number) => lead.claim({ type: 'automation-claim', boot: 'b', seq: ++seq, run: 'mac-run', id: 'p1', due, prompts: true })!;
  return { lead, disk, clock, ended, fired, pass, beat, claim };
}

/** A Mac that claims prompt automations, heard once and then gone: the cloud fires. */
async function firedInCloud() {
  const h = leadOn();
  h.beat(true);
  h.pass(6 * MIN);
  await turn();
  expect(h.fired).toHaveLength(1);
  return h;
}

describe('a host restart during a cloud prompt run', () => {
  it('follows the run it claimed, and fires nothing more while it goes', async () => {
    const before = await firedInCloud();
    let finish!: (result: AutomationRunResult) => void;
    const resume = vi.fn(() => new Promise<AutomationRunResult>((resolve) => (finish = resolve)));
    const after = leadOn({ resume }, before.disk, before.clock);
    // Another due time, inside the run's limit.
    after.pass(5 * MIN);
    await turn();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(resume).toHaveBeenCalledWith({ id: 'p1', due: T0 + 5 * MIN }, before.fired[0]);
    expect(after.ended).toEqual([]);
    expect(after.fired).toEqual([]);

    finish(DONE);
    await turn();
    expect(after.ended).toEqual([expect.objectContaining({ run: before.fired[0], outcome: 'counted', by: 'cloud', alert: false })]);
  });

  it('keeps the claim while it cannot say, and asks again', async () => {
    const before = await firedInCloud();
    const resume = vi.fn(() => {
      throw new Error('not read yet');
    });
    const audit = vi.fn();
    const after = leadOn({ resume, audit }, before.disk, before.clock);
    after.pass(MIN);
    expect(resume.mock.calls.length).toBeGreaterThan(1);
    expect(audit.mock.calls.filter(([event]) => event === 'automation-resume-later')).toHaveLength(1);
    expect(after.ended).toEqual([]);
    expect(after.fired).toEqual([]);
  });

  it('still ends a command’s run, which went with the process', async () => {
    const before = await firedInCloud();
    const after = leadOn({ resume: () => null }, before.disk, before.clock);
    after.pass(MIN);
    expect(after.ended).toEqual([expect.objectContaining({ run: before.fired[0], outcome: 'failed', alert: true })]);
  });
});

describe('a Mac that does not claim prompt automations', () => {
  it('is never doubled by the cloud, and leaves no run to repeat', async () => {
    const h = leadOn();
    // Its beat does not say so: an older app, which runs them on its own.
    h.beat(false);
    h.pass(30 * MIN);
    await turn();
    expect(h.fired).toEqual([]);
    const due = h.disk.file!.automations.p1!.due!;
    expect(due).toBeGreaterThan(h.clock.now - 2 * MIN);
    // Updated again: the cloud covers it once more.
    h.beat(true);
    h.pass(12 * MIN);
    await turn();
    expect(h.fired).toHaveLength(1);
  });

  it('that says nothing at all is waited for, then treated the same', async () => {
    let silent = true;
    const h = leadOn({ unprovenMac: () => silent });
    // An app that claims them spoke last; then one that never beats connects.
    h.beat(true);
    h.pass(30 * MIN);
    await turn();
    expect(h.fired).toEqual([]);
    expect(h.disk.file!.automations.p1!.due!).toBeGreaterThan(h.clock.now - 3 * MIN);
    silent = false;
    h.pass(12 * MIN);
    await turn();
    expect(h.fired).toHaveLength(1);
  });

  it('keeps an owed run through a reconnect, until it knows what the Mac is', async () => {
    let unproven = false;
    const h = leadOn({ unprovenMac: () => unproven });
    h.beat(true);
    const due = T0 + 5 * MIN;
    h.clock.now = due;
    expect(h.claim(due).claim).toEqual({ granted: true });
    // The Mac never starts it: the next beat leaves it off, so it is owed.
    h.clock.now += 2 * MIN;
    h.beat(true);
    expect(h.disk.file!.automations.p1!.owed).toBe(due);
    // A reconnect, a tick before the new session's first beat.
    unproven = true;
    h.lead.tick(1_000, true, true);
    expect(h.disk.file!.automations.p1!.owed).toBe(due);
    unproven = false;
    h.lead.tick(1_000, true, true);
    await turn();
    expect(h.fired).toHaveLength(1);
  });

  it('costs a Mac that has only just connected nothing', () => {
    let silent = false;
    const h = leadOn({ unprovenMac: () => silent });
    h.beat(true);
    const due = h.disk.file!.automations.p1?.due ?? T0 + 5 * MIN;
    h.clock.now = due + 3 * MIN;
    silent = true;
    h.lead.tick(1_000, true, true);
    silent = false;
    expect(h.claim(due).claim).toEqual({ granted: true });
  });
});

describe('a list that cannot be read', () => {
  it('forgets nothing and lets nothing be claimed past it', () => {
    let broken = false;
    const command: ClaimedAutomation = { id: 'c1', when: every, safeToRunTwice: false };
    const h = leadOn({ grants: () => (broken ? [command] : [command, claimedPrompt({ id: 'p1', when: every })]), partial: () => broken });
    h.beat(true);
    const due = h.disk.file!.automations.p1!.due!;
    broken = true;
    h.pass(MIN);
    expect(h.disk.file!.automations.p1!.due).toBe(due);
    // No word on it, so the Mac decides as it does with no answer.
    expect(h.claim(due)).toEqual({ automations: [], runs: [] });
    broken = false;
    expect(h.claim(due).claim).toEqual({ granted: true });
  });
});

describe('the host’s seam', () => {
  /** `disk`: the folder and clock of an earlier host, as a restart finds them. */
  const hostWith = (lists: string[], over: Partial<HostPromptAutomations> = {}, disk?: { dir: string; clock: { now: number } }) => {
    const dir = disk?.dir ?? mkdtempSync(join(tmpdir(), 'sb-prompt-seam-'));
    if (!disk) dirs.push(dir);
    const clock = disk?.clock ?? { now: T0 };
    const prompts = {
      holds: (id: string) => id === 'p1',
      list: vi.fn(() => [claimedPrompt({ id: 'p1', when: every })]),
      run: vi.fn(async () => undefined),
      resume: vi.fn(async () => undefined),
      ended: vi.fn(),
      ...over,
    } satisfies HostPromptAutomations;
    const command: ClaimedAutomation = { id: 'c1', when: every, safeToRunTwice: false };
    const commandRun = vi.fn(async () => DONE);
    const host = {
      opts: { lists, automations: { store: { list: () => [command] }, run: commandRun, prompts } },
      store: { dir, stopped: false },
      sessions: new Map(),
      state: { owner: 'mac' },
      now: () => clock.now,
      audit: () => undefined,
      say: vi.fn(),
      reply: () => undefined,
      locked: false,
    } as unknown as CloudHost;
    const row = { client: 'mac', session: { closed: false } } as unknown as HostSessionRow;
    const fire = async () => {
      const lead = automationLeadOf(host)!;
      handleAutomationOp(host, 'ch', row, { type: 'automation-beat', boot: 'b', seq: 1, runs: [], prompts: true });
      clock.now += 6 * MIN;
      lead.tick(6 * MIN, true, true);
      await turn();
      await turn();
    };
    /** A connection of the owner Mac, and a beat from it that says it claims prompt automations. */
    const connect = (channel: string) => {
      const session = { client: 'mac', session: { closed: false } } as unknown as HostSessionRow;
      host.sessions.set(channel, session);
      let seq = 0;
      const beat = () => handleAutomationOp(host, channel, session, { type: 'automation-beat', boot: channel, seq: ++seq, runs: [], prompts: true });
      const drop = () => void host.sessions.delete(channel);
      return { beat, drop };
    };
    const pass = async (ms: number) => {
      clock.now += ms;
      automationLeadOf(host)!.tick(ms, true, true);
      await turn();
      await turn();
    };
    return { host, prompts, commandRun, fire, connect, pass, disk: { dir, clock } };
  };

  const both = [AUTOMATIONS_FEATURE, PROMPT_AUTOMATIONS_FEATURE];

  it('asks its own side to follow the run a restart left going, until it can say', async () => {
    const before = hostWith(both, { run: vi.fn(() => new Promise<void>(() => undefined)) });
    await before.fire();
    const run = vi.mocked(before.prompts.run).mock.calls[0]![1];

    let finish!: () => void;
    const resume = vi
      .fn<HostPromptAutomations['resume']>()
      .mockImplementationOnce(() => {
        throw new Error('cannot say yet');
      })
      .mockImplementation(() => new Promise<void>((resolve) => (finish = resolve)));
    const after = hostWith(both, { resume }, before.disk);
    await after.pass(15_000);
    await after.pass(15_000);
    await after.pass(15_000);
    expect(resume.mock.calls).toEqual([
      [{ id: 'p1', due: T0 + 5 * MIN }, run],
      [{ id: 'p1', due: T0 + 5 * MIN }, run],
    ]);
    expect(after.prompts.ended).not.toHaveBeenCalled();

    finish();
    await turn();
    await turn();
    expect(after.prompts.ended).toHaveBeenCalledWith(expect.objectContaining({ run, outcome: 'counted', by: 'cloud' }));
    expect(after.prompts.run).not.toHaveBeenCalled();
  });

  it('takes a session’s word that its Mac claims them, and fires for none that has not said so', async () => {
    mac.online = true;
    const h = hostWith(both);
    const earlier = h.connect('earlier');
    earlier.beat();
    earlier.drop();
    // The same app, or an older one, connected again and not heard from yet.
    const now = h.connect('now');
    await h.pass(6 * MIN);
    expect(h.commandRun).toHaveBeenCalled();
    expect(h.prompts.run).not.toHaveBeenCalled();

    now.beat();
    await h.pass(6 * MIN);
    expect(h.prompts.run).toHaveBeenCalledTimes(1);
  });

  it('fires a prompt automation through its own side, only where the host lists it', async () => {
    const on = hostWith([AUTOMATIONS_FEATURE, PROMPT_AUTOMATIONS_FEATURE]);
    const off = hostWith([AUTOMATIONS_FEATURE]);
    await on.fire();
    await off.fire();
    expect(on.prompts.run).toHaveBeenCalledWith({ id: 'p1', due: T0 + 5 * MIN }, expect.stringMatching(/^cloud-/));
    expect(on.prompts.ended).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1', outcome: 'counted', by: 'cloud' }));
    expect(on.commandRun).toHaveBeenCalledTimes(1);
    expect(off.prompts.list).not.toHaveBeenCalled();
    expect(off.prompts.run).not.toHaveBeenCalled();
    expect(welcomeFeatures(on.host).features).toEqual([AUTOMATIONS_FEATURE, PROMPT_AUTOMATIONS_FEATURE]);
    expect(welcomeFeatures(off.host).features).toEqual([AUTOMATIONS_FEATURE]);
  });

  it('goes on firing command automations when the prompt list throws', async () => {
    const h = hostWith([AUTOMATIONS_FEATURE, PROMPT_AUTOMATIONS_FEATURE], {
      list: vi.fn(() => {
        throw new Error('unreadable');
      }),
    });
    await h.fire();
    expect(h.commandRun).toHaveBeenCalledTimes(1);
    expect(vi.mocked(h.host.say).mock.calls).toContainEqual(['prompt automations cannot be listed: Error']);
    expect(vi.mocked(h.host.say).mock.calls.filter(([line]) => line.startsWith('prompt automations'))).toHaveLength(1);
  });
});

describe('what a shipped host lists', () => {
  // Both kinds of automation, and no `connections`: a run's tokens need no listing of it.
  it('lists prompt automations beside command automations', () => {
    expect(shippedHostLists()).toEqual([AUTOMATIONS_FEATURE, PROMPT_AUTOMATIONS_FEATURE]);
  });
});
