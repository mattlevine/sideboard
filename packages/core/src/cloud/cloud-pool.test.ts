import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCloudWorkspace, lockCloud, workspaceOp } from './client/client-flows.js';
import { openCards } from './host/host-journal-ops.js';
import { startedMs } from './host/host-pool.js';
import { hostAppName } from './fly/fly-api.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { startPool } from './testing/pool-stack.js';
import { parseStackConfig } from './stack-config.js';

/**
 * S2b in one process (docs/system/self-hosted-cloud.md §2.4, §7, §16 S2):
 * the cloud host's pool, caps, admission with reservations, metering from
 * Fly's events, the budget, leases, wake, idle stop and Lock, on a fake Fly
 * whose machines are real single-workspace hosts.
 */

const spec = (title = 'ws') => ({ project: '/a', repo: 'owner/repo', branch: 'main', title, harness: 'claude' as const });
const cards = (stack: CloudStack) => stack.host.journal.after(0).filter((e) => e.kind === 'ask' && e.body.kind === 'notice');
const audits = (stack: CloudStack, event: string) => stack.host.store.audit().filter((e) => e.event === event);

describe('the workspace pool on Fly (S2b)', () => {
  let stack: CloudStack;
  let p: Awaited<ReturnType<typeof startPool>>;
  afterEach(async () => {
    await p?.close();
    await stack?.close();
    p = undefined as never;
    stack = undefined as never;
  });

  async function setup(opts: Parameters<typeof startPool>[1] = {}, items: Parameters<typeof approveAsOwner>[1] = []) {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, items);
    p = await startPool(stack, opts);
    return mac;
  }

  it('refuses the 11th machine, the 7th create in an hour and a performance size, each audited with a Needs you row (S2 check 7)', async () => {
    const mac = await setup({ limits: { maxCreatesPerHour: 60 }, boot: false });
    for (let i = 0; i < 10; i++) {
      const made = await createCloudWorkspace(mac, spec(`w${i}`));
      expect(made.view).toBe('applied');
      await p.pool.stop(made.workspaceId!, 'test');
    }
    const eleventh = await createCloudWorkspace(mac, spec('w10'));
    expect(eleventh.view).toBe('refused');
    expect(eleventh.reason).toMatch(/10 cloud workspaces exist/);
    const perf = await createCloudWorkspace(mac, { ...spec('perf'), size: 'performance-8x' as never });
    expect(perf.view).toBe('refused');
    expect(audits(stack, 'cap-refused').map((e) => e.data.cap)).toEqual(['max_machines', 'sizes']);
    expect(cards(stack).length).toBe(2);
    // The hourly cap, on its own.
    p.pool.limits.maxCreatesPerHour = 6;
    p.pool.limits.maxMachines = 50;
    const seventh = await createCloudWorkspace(mac, spec('h'));
    expect(seventh.view).toBe('refused');
    expect(audits(stack, 'cap-refused').at(-1)!.data.cap).toBe('max_creates_per_hour');
    expect(cards(stack).length).toBe(3);
    // No performance or GPU guest ever reached Fly.
    expect(p.fly.calls.filter((c) => c.method === 'createWorkspaceMachine').every((c) => (c.args as { guest: { cpuKind: string } }).guest.cpuKind === 'shared')).toBe(true);
  });

  it('ten simultaneous wakes of ten stopped workspaces leave at most 3 started; the rest are refused, each audited, under one Needs you row (S2 check 22)', async () => {
    const mac = await setup({ limits: { maxCreatesPerHour: 60 } });
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const made = await createCloudWorkspace(mac, spec(`w${i}`));
      ids.push(made.workspaceId!);
      await p.pool.stop(made.workspaceId!, 'test');
    }
    const before = cards(stack).length;
    const results = await Promise.all(ids.map((id) => p.pool.wake(id)));
    expect(results.filter(Boolean).length).toBe(3);
    const started = (await p.fly.listMachines(p.app)).filter((m) => m.state === 'started').length;
    expect(started).toBe(3);
    expect(audits(stack, 'start-admitted').length).toBeGreaterThanOrEqual(3);
    expect(audits(stack, 'cap-refused').filter((e) => e.data.cap === 'max_running').length).toBe(7);
    // One open Needs you card per cap, not one per refusal (third review of #626); each refusal is still audited above.
    expect(cards(stack).length - before).toBe(1);
    const openCap = () => Object.values(openCards(stack.host)).filter((c) => c.kind === 'notice' && c.fields.cap === 'max_running');
    expect(openCap().length).toBe(1);

    // The cap admits again (one stops, another starts): its card closes, so the next burst raises a new one (fourth review of #626).
    const startedIds = ids.filter((_, i) => results[i]);
    const waiting = ids.filter((_, i) => !results[i]);
    await p.pool.stop(startedIds[0]!, 'test');
    expect(await p.pool.wake(waiting[0]!)).toBeTruthy();
    expect(openCap()).toEqual([]);
    const second = await Promise.all(waiting.slice(1).map((id) => p.pool.wake(id)));
    expect(second.some(Boolean)).toBe(false);
    expect(cards(stack).length - before).toBe(2);
    expect(openCap().length).toBe(1);
  });

  it('slow starts hold their reservations: at most max_running starting or started at any sampled moment (S2 check 25)', async () => {
    const mac = await setup({ limits: { maxCreatesPerHour: 60 }, boot: false });
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const made = await createCloudWorkspace(mac, spec(`w${i}`));
      ids.push(made.workspaceId!);
      await p.pool.stop(made.workspaceId!, 'test');
    }
    // Every start sits in `starting` for 300 ms before Fly says started.
    for (const id of ids) p.fly.holdStarting.add(stack.host.machines.byWorkspace(id)!.machineId);
    let max = 0;
    const sample = setInterval(async () => {
      const ms = await p.fly.listMachines(p.app);
      max = Math.max(max, ms.filter((m) => m.state === 'starting' || m.state === 'started').length, p.pool.runningIds().size);
    }, 20);
    const release = setTimeout(() => {
      void p.fly.listMachines(p.app).then((ms) => {
        for (const m of ms) if (m.state === 'starting') void p.fly.releaseStarting(p.app, m.id).catch(() => {});
      });
    }, 300);
    await Promise.all(ids.map((id) => p.pool.wake(id).catch(() => false)));
    clearInterval(sample);
    clearTimeout(release);
    expect(max).toBeLessThanOrEqual(3);
    expect(max).toBe(3);
  }, 30_000);

  it('a stuck start and a start that timed out keep their slots until a read shows their state (S2 check 29)', async () => {
    const mac = await setup({ limits: { maxRunning: 2, maxCreatesPerHour: 60 }, boot: false });
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) {
      const made = await createCloudWorkspace(mac, spec(`w${i}`));
      ids.push(made.workspaceId!);
      await p.pool.stop(made.workspaceId!, 'test');
    }
    const [stuck, timedOut, third] = ids.map((id) => stack.host.machines.byWorkspace(id)!.machineId) as [string, string, string];
    p.fly.holdStarting.add(stuck);
    p.fly.startTimesOut.add(timedOut);
    p.pool.opts.startTimeoutS = 0;
    expect(await p.pool.wake(ids[0]!)).toBe(false);
    expect(await p.pool.wake(ids[1]!)).toBe(false);
    expect(p.pool.runningIds()).toEqual(new Set([stuck, timedOut]));
    expect(await p.pool.wake(ids[2]!)).toBe(false);
    expect(audits(stack, 'cap-refused').at(-1)!.data).toMatchObject({ cap: 'max_running', running: 2 });
    // A read: the timed-out one is started (it holds its slot as running), the stuck one still starting.
    await p.pool.reconcile();
    expect(p.pool.runningIds()).toEqual(new Set([stuck, timedOut]));
    await p.fly.stopMachine(p.app, timedOut);
    await p.pool.reconcile();
    await p.pool.meter();
    expect(p.pool.runningIds().has(timedOut)).toBe(false);
    expect(p.pool.runningIds().has(stuck)).toBe(true);
    void third;
  }, 30_000);

  it('crossing the hours budget stops every running machine mid-turn within one metering pass, lists them, and refuses the next wake (S2 checks 23 and 24)', async () => {
    let clock = Date.now();
    const mac = await setup({ now: () => clock }, [{ id: 'env:/a:K', project: '/a', name: 'K', kind: 'env', version: 1, value: canary(), cloudOnly: true, cloudOnlyConfirmed: true }]);
    void clock;
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await createCloudWorkspace(mac, spec(`w${i}`))).workspaceId!);
    await until(() => ids.every((id) => p.hostFor(id)?.connected), 5000, 'hosts connected');
    for (const id of ids) await workspaceOp(mac, id, 'send', { chatId: 'c', text: 'hold' });
    await until(() => ids.every((id) => p.hostFor(id)?.runningTurns() === 1), 5000, 'turns running');
    // Two minutes above current use, then time passes on Fly's clock: three machines use 1.5 minutes in 30 s.
    await p.pool.meter();
    p.pool.limits.maxMachineHours = p.pool.hoursThisMonth() + 2 / 60;
    clock += 30_000;
    await p.pool.meter();
    expect(audits(stack, 'budget-stop')).toEqual([]);
    clock += 30_000;
    const t0 = Date.now();
    await p.pool.meter();
    expect(Date.now() - t0).toBeLessThan(60_000);
    const stop = audits(stack, 'budget-stop');
    expect(stop.length).toBe(1);
    expect((stop[0]!.data.machines as string[]).length).toBe(3);
    expect((await p.fly.listMachines(p.app)).filter((m) => m.state === 'started')).toEqual([]);
    expect(cards(stack).some((c) => (c.body.fields as { title?: string }).title === 'Monthly machine-hour budget reached')).toBe(true);
    expect(await p.pool.wake(ids[0]!)).toBe(false);
    expect(p.pool.mayRenewLease(stack.host.machines.byWorkspace(ids[0]!)!.machineId)).toBe(false);
  });

  it('a raised dollar budget lifts the stop at the next reading, with no manual reset; hours and dollars are reconciled apart (review blocker 8)', async () => {
    const mac = await setup();
    const made = await createCloudWorkspace(mac, spec());
    const id = made.workspaceId!;
    await until(() => Boolean(p.hostFor(id)?.connected), 5000, 'host connected');
    let cents = 150;
    (p.fly as { monthCents?: () => Promise<number> }).monthCents = async () => cents; // a compute that prices its usage, as Sprites does
    p.pool.limits.maxMonthlyCents = 100;
    await p.pool.meter();
    expect(audits(stack, 'spend-stop').length).toBe(1);
    expect(await p.pool.wake(id)).toBe(false);
    // The person raises the dollar budget (a redeploy carries it in the host's env): the next reading lifts the stop.
    p.pool.limits.maxMonthlyCents = 500;
    await p.pool.meter();
    expect(p.pool.budgetStopped).toBeNull();
    expect(audits(stack, 'budget-lifted').length).toBe(1);
    expect(await p.pool.wake(id)).toBe(true);
    // Over on dollars again; raising only the machine-hour budget does not lift a dollar stop.
    cents = 600;
    await p.pool.meter();
    expect(p.pool.budgetStopped).not.toBeNull();
    p.pool.setBudget(10_000);
    expect(p.pool.budgetStopped).not.toBeNull();
    // Dollars back under, hours over: still stopped.
    cents = 10;
    p.pool.limits.maxMachineHours = 0;
    await p.pool.meter();
    expect(p.pool.budgetStopped).not.toBeNull();
    p.pool.setBudget(10_000);
    expect(p.pool.budgetStopped).toBeNull();
  });

  it('stops one workspace at the limit its Mac sent ahead, and starts it no more that month', async () => {
    const mac = await setup({ limits: { maxRunning: 2 } });
    const [a, b] = [await createCloudWorkspace(mac, spec('a')), await createCloudWorkspace(mac, spec('b'))].map((w) => w.workspaceId!);
    await until(() => Boolean(p.hostFor(a!)?.connected && p.hostFor(b!)?.connected), 5000, 'hosts connected');
    const machine = stack.host.machines.byWorkspace(a!)!.machineId!;
    let spent = 2100;
    // A compute that prices its usage, per machine too, as Sprites does.
    Object.assign(p.fly, { monthCents: async () => spent, machineCents: (id: string) => (id === machine ? spent : 100) });
    p.pool.limits.maxMonthlyCents = 10_000;
    p.pool.limits.maxWorkspaceCents = 2000;
    await p.pool.meter();
    await p.pool.meter();
    expect(audits(stack, 'spend-workspace-stop').map((e) => e.data.workspace)).toEqual([a]);
    expect(Object.values(openCards(stack.host)).map((c) => c.fields.title)).toContain('A cloud workspace reached its $20.00 spend limit for the month');
    expect(await p.pool.wake(a!)).toBe(false);
    // The others, and the stack's budget, are as they were.
    await p.pool.stop(b!, 'test');
    expect(await p.pool.wake(b!)).toBe(true);
    expect(p.pool.budgetStopped).toBeNull();
    // Under it again (a new month reads from nothing, or the limit was raised): it starts.
    spent = 0;
    await p.pool.meter();
    expect(await p.pool.wake(a!)).toBe(true);

    // A start admitted under the limit and held up until it is reached starts nothing, and earns no lease.
    await p.pool.stop(a!, 'test');
    expect(p.pool.mayRenewLease(machine)).toBe(true);
    const read = p.fly.getMachine.bind(p.fly);
    vi.spyOn(p.fly, 'getMachine').mockImplementationOnce(async (...args) => {
      spent = 2100;
      await p.pool.meter();
      return read(...args);
    });
    const starts = vi.spyOn(p.fly, 'startMachine');
    expect(await p.pool.wake(a!)).toBe(false);
    expect(starts).not.toHaveBeenCalled();
    expect(audits(stack, 'wake-cancelled').at(-1)!.data.reason).toMatch(/spend limit/);
    expect(p.pool.mayRenewLease(machine)).toBe(false);
    expect(p.pool.mayRenewLease(stack.host.machines.byWorkspace(b!)!.machineId!)).toBe(true);
  });

  it('metered time is the sum of started intervals in Fly’s events, in any order and from the month’s start (S2 check 26, partial: the arithmetic only; a host frozen and restored mid-run is not exercised)', async () => {
    const t = Date.UTC(2026, 11, 10, 12);
    const ev = (status: string, min: number) => ({ type: status, status, timestamp: t + min * 60_000 });
    // Run 10 minutes; the host was frozen for 4 of them, which events do not care about.
    expect(startedMs([ev('started', 0), ev('stopped', 10)], Date.UTC(2026, 11, 1), t + 3_600_000)).toBe(10 * 60_000);
    // Newest-first, as Fly returns them, and a still-running machine counted to now.
    expect(startedMs([ev('started', 20), ev('stopped', 10), ev('started', 0)], Date.UTC(2026, 11, 1), t + 25 * 60_000)).toBe(15 * 60_000);
    // A run that began last month counts only from the first.
    expect(startedMs([ev('started', -60 * 24 * 12)], Date.UTC(2026, 11, 1), Date.UTC(2026, 11, 1) + 60_000)).toBe(60_000);
    expect(startedMs([{ type: 'x', status: 'started', timestamp: Number.NaN }], 0, t)).toBeNull();
  });

  it('a hidden event history blocks every lease until usage reconciles (S2 check 30)', async () => {
    const mac = await setup();
    const made = await createCloudWorkspace(mac, spec());
    const machineId = stack.host.machines.byWorkspace(made.workspaceId!)!.machineId;
    await until(() => Boolean(p.hostFor(made.workspaceId!)?.lastLease), 5000, 'first lease');
    p.fly.hideEvents.add(machineId);
    await p.pool.meter();
    expect(p.pool.mayRenewLease(machineId)).toBe(false);
    const leased = p.hostFor(made.workspaceId!)!.lastLease!.until;
    p.workspaces.renewLeases();
    expect(p.hostFor(made.workspaceId!)!.lastLease!.until).toBe(leased);
    expect(audits(stack, 'lease-withheld').length).toBeGreaterThan(0);
    expect(audits(stack, 'usage-unreconciled').length).toBe(1);
    p.fly.hideEvents.delete(machineId);
    await p.pool.meter();
    expect(p.pool.mayRenewLease(machineId)).toBe(true);
    expect(audits(stack, 'usage-reconciled').length).toBe(1);
  });

  it('with Fly unreachable (token expired, API down) no lease is renewed, so machines stop on their own (S2 check 27, fake fly)', async () => {
    const mac = await setup();
    const made = await createCloudWorkspace(mac, spec());
    const machineId = stack.host.machines.byWorkspace(made.workspaceId!)!.machineId;
    await until(() => Boolean(p.hostFor(made.workspaceId!)?.lastLease), 5000, 'first lease');
    p.fly.down = '401 token expired';
    await p.pool.meter();
    expect(p.pool.mayRenewLease(machineId)).toBe(false);
    // The Docker half shows the machine's own watchdog stopping it with no lease (workspace-e2e).
  });

  it('a create that timed out after Fly made the machine is found by its label; one that Fly never made is made once (S2 check 39)', async () => {
    const mac = await setup({ boot: false });
    p.fly.createTimesOut = { created: true };
    const opId = 'CCCCCCCCCCCCCCCCCCCCCC';
    const first = await createCloudWorkspace(mac, spec(), { opId });
    expect(first.view).toBe('applied'); // the host found it by label in the same attempt
    const retry = await createCloudWorkspace(mac, spec(), { opId });
    expect(retry.view).toBe('applied');
    expect((await p.fly.listMachines(p.app)).filter((m) => m.metadata['sideboard-op'] === opId).length).toBe(1);
    // Not made at all: the answer is unknown, no receipt; the retry makes exactly one.
    p.fly.createTimesOut = { created: false };
    const op2 = 'DDDDDDDDDDDDDDDDDDDDDD';
    const lost = await createCloudWorkspace(mac, spec('b'), { opId: op2 });
    expect(lost.view).toBe('queued');
    const again = await createCloudWorkspace(mac, spec('b'), { opId: op2 });
    expect(again.view).toBe('applied');
    expect((await p.fly.listMachines(p.app)).filter((m) => m.metadata['sideboard-op'] === op2).length).toBe(1);
  });

  it('Lock with three machines running stops all three through the Machines API within 30 s (S2 check 15, fake fly)', async () => {
    const mac = await setup();
    const phone = await addPhone(stack, mac);
    const ids: string[] = [];
    for (let i = 0; i < 3; i++) ids.push((await createCloudWorkspace(mac, spec(`w${i}`))).workspaceId!);
    await until(() => ids.every((id) => p.hostFor(id)?.connected), 5000, 'connected');
    const t0 = Date.now();
    const locked = await lockCloud(phone);
    expect(locked.hostConfirmed).toBe(true);
    await until(() => p.fly.calls.filter((c) => c.method === 'stopMachine').length >= 3, 30_000, 'stops');
    const machines = await p.fly.listMachines(p.app);
    expect(machines.filter((m) => m.state === 'started')).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(30_000);
    expect(audits(stack, 'machines-stopped').at(-1)!.data.reason).toBe('Lock my cloud');
  });

  it('preview: volumes have no scheduled snapshots and 1-day retention; idle stops never snapshot; suspend is refused (S2 checks 16 and 17, fake fly)', async () => {
    const mac = await setup();
    const made = await createCloudWorkspace(mac, spec());
    const row = stack.host.machines.byWorkspace(made.workspaceId!)!;
    const vol = p.fly.volumesEver.get(row.volumeId!)!;
    expect(vol.autoBackupEnabled).toBe(false);
    expect(vol.snapshotRetention).toBe(1);
    await until(() => p.hostFor(made.workspaceId!)?.connected === true, 5000, 'connected');
    p.pool.config.idleStopMs = 0;
    await until(() => p.workspaces.lastIdle.get(made.workspaceId!)?.idleSinceMs != null, 5000, 'idle report');
    for (let i = 0; i < 3; i++) {
      await p.pool.idleStop();
      await p.pool.wake(made.workspaceId!);
    }
    expect(await p.fly.listSnapshots(p.app, row.volumeId!)).toEqual([]);
    expect(p.fly.calls.some((c) => c.method === 'createSnapshot')).toBe(false);
    expect(await p.pool.stop(made.workspaceId!, 'test', 'suspend')).toBe(false);
    expect(audits(stack, 'suspend-refused').length).toBe(1);
    // The CLI refuses it too.
    expect(() => parseStackConfig('name = "abc"\nrelease = "0.1.1"\n[fly]\norg = "o"\n[workspaces]\nidle_mode = "suspend"\n')).toThrow(/suspend/);
  });

  it('no vault value goes into the Machines API config: files hold only the pin, the machine token and workspace.json (§6.3)', async () => {
    const secret = canary();
    const mac = await setup({}, [{ id: 'env:/a:K', project: '/a', name: 'K', kind: 'env', version: 1, value: secret, cloudOnly: true, cloudOnlyConfirmed: true }]);
    const made = await createCloudWorkspace(mac, spec());
    const config = p.fly.machineConfig(stack.host.machines.byWorkspace(made.workspaceId!)!.machineId)!;
    expect(JSON.stringify(config)).not.toContain(secret);
    expect(config.files.map((f) => f.guestPath).sort()).toEqual(['/run/sideboard/boot/host.pub', '/run/sideboard/boot/machine-token', '/run/sideboard/boot/workspace.json']);
    expect(Object.keys(config.env)).toEqual(['SIDEBOARD_PREVIEW']);
  });

  it('preview recovery re-clones onto a new volume and machine; neither volume ever has a snapshot (S2 check 13, fake fly)', async () => {
    const mac = await setup();
    const made = await createCloudWorkspace(mac, spec());
    const old = stack.host.machines.byWorkspace(made.workspaceId!)!;
    const fresh = await p.pool.recreate(made.workspaceId!);
    expect(fresh).not.toBeNull();
    const row = stack.host.machines.byWorkspace(fresh!.workspaceId)!;
    expect(row.volumeId).not.toBe(old.volumeId);
    expect(row.machineId).not.toBe(old.machineId);
    expect(p.fly.volumesEver.get(old.volumeId!)!.deleted).toBe(true);
    expect(await p.fly.listSnapshots(p.app, old.volumeId!)).toEqual([]);
    expect(await p.fly.listSnapshots(p.app, row.volumeId!)).toEqual([]);
    expect((await p.pool.restoreFromSnapshot(made.workspaceId!)).ok).toBe(false);
  });

  it('the pool only ever calls the workspaces app (S2 check 6, fake fly)', async () => {
    const mac = await setup();
    const made = await createCloudWorkspace(mac, spec());
    await p.pool.wake(made.workspaceId!);
    await p.pool.meter();
    await p.pool.stopAll('test');
    const apps = new Set(p.fly.calls.filter((c) => c.method !== 'createApp').map((c) => c.app));
    expect(apps).toEqual(new Set([p.app]));
    expect(apps.has(hostAppName('test'))).toBe(false);
  });
  it('a closed pool writes no pool state, so a successor on the same volume keeps its own reservations', async () => {
    await setup();
    const file = join(stack.host.store.dir, 'pool-state.json');
    p.pool.close();
    const before = existsSync(file) ? readFileSync(file, 'utf8') : null;
    expect(p.pool.admitCreate('large', 'create:late', 'late', null).ok).toBe(true);
    expect(existsSync(file) ? readFileSync(file, 'utf8') : null).toBe(before);
  });
});
