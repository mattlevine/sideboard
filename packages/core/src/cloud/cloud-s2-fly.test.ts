import { afterEach, describe, expect, it } from 'vitest';
import { createCloudWorkspace, lockCloud } from './client/client-flows.js';
import { FlyHttp } from './fly/fly-http.js';
import { FLY_EVENTS_LIMIT } from './fly/fly-workspaces.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { startPool } from './testing/pool-stack.js';
import { meteredMs } from './host/pool-meter.js';
import { wakeGate } from './host/pool-start.js';
import { ND_IN, ND_OUT, workspaceRuleset } from './workspace/nftables.js';

/**
 * The three product failures the Fly fixture found (docs/system/self-hosted-cloud.md
 * §16, "S2 on the Fly fixture"). Each test fails on the code before its fix.
 */

const spec = (title = 'ws') => ({ project: '/a', repo: 'owner/repo', branch: '', title, harness: 'claude' as const });

describe('1. the workspace firewall passes IPv6 neighbor discovery, and nothing else of ICMPv6 (S2 checks 2 and 9, in-process half)', () => {
  const rules = workspaceRuleset({ hostAddresses: ['fdaa:0:1:a7b:1::2'], uids: { sideboard: 10001, agent: 10002, egress: 10003 } });
  const chain = (name: string) => {
    const lines = rules.split('\n');
    const start = lines.findIndex((l) => l.trim().startsWith(`chain ${name} {`));
    const end = lines.findIndex((l, i) => i > start && l.trim() === '}');
    return lines.slice(start + 1, end).map((l) => l.trim());
  };

  it('accepts RA, NS and NA in and RS, NS and NA out, before each chain’s drop', () => {
    const input = chain('input');
    const output = chain('output');
    expect(input).toContain('ip6 saddr fe80::/10 ip6 hoplimit 255 icmpv6 type nd-router-advert accept');
    expect(input).toContain('ip6 hoplimit 255 icmpv6 type { nd-neighbor-solicit, nd-neighbor-advert } accept');
    expect(output).toContain('ip6 daddr { fe80::/10, ff02::/16 } ip6 hoplimit 255 icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert } accept');
    // Out, only to the link: every outbound ND rule names link-local and link-scope multicast destinations, nothing else.
    for (const r of output.filter((l) => l.includes('icmpv6'))) expect(r).toMatch(/^ip6 daddr \{ fe80::\/10, ff02::\/16 \} /);
    const before = (lines: string[], rule: string) => lines.indexOf(rule) < lines.findIndex((l) => l.includes('log prefix') && !l.includes('skuid'));
    for (const r of ND_IN) expect(before(input, r.trim())).toBe(true);
    for (const r of ND_OUT) expect(before(output, r.trim())).toBe(true);
  });

  it('every ICMPv6 rule is one of those: hop limit 255, types 133–136 only, no redirect, echo or blanket accept', () => {
    const icmp = rules.split('\n').filter((l) => /icmpv6|ipv6-icmp|l4proto/.test(l)).map((l) => l.trim());
    // The resolver rule names tcp and udp only; every other line is ND.
    const nd = icmp.filter((l) => !l.includes('l4proto { tcp, udp }'));
    expect(nd.sort()).toEqual([...ND_IN, ...ND_OUT].map((l) => l.trim()).sort());
    for (const l of nd) {
      expect(l).toContain('ip6 hoplimit 255');
      const types = l.match(/icmpv6 type (\{[^}]*\}|\S+)/)![1]!.replace(/[{}]/g, '').split(',').map((t) => t.trim());
      for (const t of types) expect(['nd-router-solicit', 'nd-router-advert', 'nd-neighbor-solicit', 'nd-neighbor-advert']).toContain(t);
    }
    expect(rules).not.toMatch(/nd-redirect|echo-request|echo-reply|meta l4proto icmpv6 accept/);
  });
});

describe('2. machine events are read 50 at a time, as Fly serves them (S2 checks 23, 24, 26 and 30)', () => {
  it('FlyHttp asks for limit=50, which Fly accepts, and refuses to ask for more', async () => {
    const urls: string[] = [];
    // Fly's answer to any other limit (fixture, 2026-12-15).
    const fetchImpl = (async (url: string | URL) => {
      const u = new URL(String(url));
      urls.push(u.pathname + u.search);
      const limit = Number(u.searchParams.get('limit'));
      if (!(limit > 0 && limit <= 50)) return new Response(JSON.stringify({ error: 'Limit: value must be inside range (0, 50]' }), { status: 400 });
      return new Response(JSON.stringify([{ type: 'start', status: 'started', timestamp: 2 }, { type: 'launch', status: 'created', timestamp: 1 }]), { status: 200 });
    }) as typeof fetch;
    const fly = new FlyHttp('t', { fetchImpl });
    expect(await fly.machineEvents('ws-app', 'm1', FLY_EVENTS_LIMIT)).toEqual([
      { type: 'start', status: 'started', timestamp: 2 },
      { type: 'launch', status: 'created', timestamp: 1 },
    ]);
    expect(urls).toEqual(['/v1/apps/ws-app/machines/m1/events?limit=50']);
    await expect(fly.machineEvents('ws-app', 'm1', 1000)).rejects.toThrow(/1 to 50/);
    expect(urls).toHaveLength(1);
  });

  it('a start in the checkpoint’s own millisecond counts when Fly lists it after the stop; a window cut there is a gap', () => {
    const t = Date.UTC(2026, 11, 10, 12);
    const month = Date.UTC(2026, 11, 1);
    const cp = { machine: 'm', at: t, ms: 60_000, month };
    // Newest first, as Fly lists them: stopped at t (the checkpoint), then started in the same millisecond.
    const events = [
      { type: 'start', status: 'started', timestamp: t },
      { type: 'exit', status: 'stopped', timestamp: t },
      { type: 'start', status: 'started', timestamp: t - 60_000 },
    ];
    expect(meteredMs(events, cp, month, t + 120_000)).toBe(60_000 + 120_000);
    // A stopped machine that started and stopped in one millisecond (a crash on boot): nothing after the checkpoint.
    const crash = [
      { type: 'exit', status: 'stopped', timestamp: t },
      { type: 'start', status: 'started', timestamp: t },
      { type: 'exit', status: 'stopped', timestamp: t - 60_000 },
      { type: 'start', status: 'started', timestamp: t - 120_000 },
    ];
    expect(meteredMs(crash, cp, month, t + 120_000)).toBe(60_000);
    // Only the start is left: the window may have lost events of that millisecond.
    expect(meteredMs([events[0]!], cp, month, t + 120_000)).toBeNull();
  });

  it('a stop and a restart in one millisecond never undercount, whichever order Fly lists them in (review of #609)', () => {
    const t0 = Date.UTC(2026, 11, 10, 12);
    const month = Date.UTC(2026, 11, 1);
    const min = 60_000;
    const created = { type: 'launch', status: 'created', timestamp: t0 };
    const started = { type: 'start', status: 'started', timestamp: t0 };
    const stop10 = { type: 'exit', status: 'stopped', timestamp: t0 + 10 * min };
    const start10 = { type: 'start', status: 'started', timestamp: t0 + 10 * min };
    // A 60-minute run with a restart at minute 10, listed either way round: 60 minutes, not 10.
    expect(meteredMs([start10, stop10, started, created], undefined, month, t0 + 60 * min)).toBe(60 * min);
    expect(meteredMs([stop10, start10, started, created], undefined, month, t0 + 60 * min)).toBe(60 * min);
    // Fly's ids order that millisecond the other way from its list: round up.
    const stopped = { type: 'exit', status: 'stopped', timestamp: t0 + 5 * min };
    const tieStart = { type: 'start', status: 'started', timestamp: t0 + 10 * min, id: '01M9XRE0000000000000000002' };
    const tieStop = { type: 'exit', status: 'stopped', timestamp: t0 + 10 * min, id: '01M9XRE0000000000000000001' };
    expect(meteredMs([tieStop, tieStart, stopped, started, created], undefined, month, t0 + 60 * min)).toBe(5 * min + 50 * min);
    // Agreeing ids and list, on a stopped machine: started and stopped in that millisecond, so it stays stopped.
    expect(meteredMs([{ ...tieStop, id: '2' }, { ...tieStart, id: '1' }, stopped, started, created], undefined, month, t0 + 60 * min)).toBe(5 * min);
  });

  it('a stop and a restart in one millisecond count against the budget: no lease past it (review of #609)', async () => {
    let clock = Date.UTC(2026, 11, 10, 12);
    const { mac, p, stack } = await pool(() => clock);
    p.pool.limits.maxMachineHours = 0.5;
    const made = await createCloudWorkspace(mac, spec());
    const machineId = stack.host.machines.byWorkspace(made.workspaceId!)!.machineId;
    clock += 10 * 60_000;
    // Fly records a stop and a restart in the same millisecond.
    await p.fly.stopMachine(p.app, machineId);
    await p.fly.startMachine(p.app, machineId);
    await p.pool.meter();
    clock += 50 * 60_000;
    await p.pool.meter();
    expect(p.pool.hoursThisMonth() * 60).toBeGreaterThanOrEqual(60);
    expect(p.pool.mayRenewLease(machineId)).toBe(false);
    expect(stack.host.store.audit().some((e) => e.event === 'budget-stop')).toBe(true);
  });

  let stack: CloudStack | undefined;
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    await stack?.close();
    stack = undefined;
    close = undefined;
  });

  async function pool(clock: () => number) {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, []);
    const p = await startPool(stack, { now: clock, boot: false });
    close = () => p.close();
    await until(() => p.pool.ready, 5000, 'pool ready');
    return { mac, p, stack };
  }

  it('a month with more runs than Fly’s 50 events is metered in full: the last checkpoint plus the time after it', async () => {
    let clock = Date.UTC(2026, 11, 10, 12);
    const { mac, p, stack } = await pool(() => clock);
    const made = await createCloudWorkspace(mac, spec());
    const machineId = stack.host.machines.byWorkspace(made.workspaceId!)!.machineId;
    await p.fly.stopMachine(p.app, machineId).catch(() => {});
    await p.pool.meter();
    expect(p.pool.mayRenewLease(machineId)).toBe(true);
    const base = p.pool.hoursThisMonth() * 60;
    // 30 runs of one minute, each metered after it stops: 60 events, more than Fly serves.
    for (let i = 0; i < 30; i++) {
      clock += 60_000;
      await p.fly.startMachine(p.app, machineId);
      clock += 60_000;
      await p.fly.stopMachine(p.app, machineId);
      await p.pool.meter();
    }
    expect(p.pool.mayRenewLease(machineId)).toBe(true);
    expect(p.pool.hoursThisMonth() * 60 - base).toBeCloseTo(30, 5);
    // A run in progress counts to now, on top of the checkpoint.
    clock += 60_000;
    await p.fly.startMachine(p.app, machineId);
    clock += 3 * 60_000;
    await p.pool.meter();
    expect(p.pool.hoursThisMonth() * 60 - base).toBeCloseTo(33, 5);
    expect(stack.host.store.audit().filter((e) => e.event === 'usage-unreconciled')).toEqual([]);
  });

  it('more than 50 events since the last checkpoint is a gap: no lease until it closes (continuity kept)', async () => {
    let clock = Date.UTC(2026, 11, 10, 12);
    const { mac, p, stack } = await pool(() => clock);
    const made = await createCloudWorkspace(mac, spec());
    const machineId = stack.host.machines.byWorkspace(made.workspaceId!)!.machineId;
    await p.pool.meter();
    expect(p.pool.mayRenewLease(machineId)).toBe(true);
    for (let i = 0; i < 30; i++) {
      clock += 60_000;
      await p.fly.stopMachine(p.app, machineId).catch(() => {});
      clock += 60_000;
      await p.fly.startMachine(p.app, machineId);
    }
    await p.pool.meter();
    expect(p.pool.mayRenewLease(machineId)).toBe(false);
    expect(stack.host.store.audit().filter((e) => e.event === 'usage-unreconciled')).toHaveLength(1);
  });
});

describe('3. recovery releases the destroyed machine’s slot (S2 checks 7, 13 and 22)', () => {
  let stack: CloudStack | undefined;
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    await stack?.close();
    stack = undefined;
    close = undefined;
  });

  it('with max_running full, recreating one workspace is admitted, and the old machine no longer counts', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, []);
    const p = await startPool(stack, { limits: { maxRunning: 2 } });
    close = () => p.close();
    const a = await createCloudWorkspace(mac, spec('a'));
    const b = await createCloudWorkspace(mac, spec('b'));
    const oldA = stack.host.machines.byWorkspace(a.workspaceId!)!.machineId;
    const bId = stack.host.machines.byWorkspace(b.workspaceId!)!.machineId;
    expect(p.pool.runningIds()).toEqual(new Set([oldA, bId]));
    const fresh = await p.pool.recreate(a.workspaceId!);
    expect(fresh).not.toBeNull();
    expect(stack.host.store.audit().filter((e) => e.event === 'cap-refused')).toEqual([]);
    expect(p.pool.runningIds()).toEqual(new Set([fresh!.machineId, bId]));
    expect(p.pool.runningIds().has(oldA)).toBe(false);
  });

  it('an events answer that was in flight when recovery destroyed the machine does not bring its slot back (review of #609)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, []);
    const p = await startPool(stack, { limits: { maxRunning: 2 } });
    close = () => p.close();
    const a = await createCloudWorkspace(mac, spec('a'));
    const b = await createCloudWorkspace(mac, spec('b'));
    const oldA = stack.host.machines.byWorkspace(a.workspaceId!)!.machineId;
    const bId = stack.host.machines.byWorkspace(b.workspaceId!)!.machineId;
    // Fly answers A's events read as of the call ("started"), but slowly.
    let answer!: () => void;
    p.fly.holdEvents.set(oldA, new Promise<void>((r) => (answer = r)));
    const asked = p.fly.calls.length;
    const metering = p.pool.meter();
    await until(() => p.fly.calls.slice(asked).some((c) => c.method === 'machineEvents' && (c.args as { id?: string }).id === oldA), 5000, 'A’s events requested');
    const fresh = await p.pool.recreate(a.workspaceId!);
    expect(fresh).not.toBeNull();
    answer();
    await metering;
    expect(p.pool.runningIds()).toEqual(new Set([fresh!.machineId, bId]));
    // Still one slot free for a wake, not a refusal.
    expect(stack.host.store.audit().filter((e) => e.event === 'cap-refused')).toEqual([]);
  });

  it('a destroy Fly did not confirm keeps the old machine counted and makes no second one', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, []);
    const p = await startPool(stack, { limits: { maxRunning: 2 } });
    close = () => p.close();
    const a = await createCloudWorkspace(mac, spec('a'));
    const oldA = stack.host.machines.byWorkspace(a.workspaceId!)!.machineId;
    const before = (await p.fly.listMachines(p.app)).length;
    p.fly.down = '503 unavailable';
    expect(await p.pool.recreate(a.workspaceId!)).toBeNull();
    p.fly.down = null;
    expect(p.pool.runningIds().has(oldA)).toBe(true);
    expect((await p.fly.listMachines(p.app)).length).toBe(before);
    expect(stack.host.store.audit().some((e) => e.event === 'workspace-recreate-failed')).toBe(true);
  });
});

describe('4. a wake right after a stop waits out Fly’s stopping, keeping its slot (S2 check 16, fixture run 7)', () => {
  let stack: CloudStack | undefined;
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    await stack?.close();
    stack = undefined;
    close = undefined;
  });

  it('FlyHttp reads a machine’s version (instance_id) and pins `wait` to it', async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string | URL) => {
      const u = new URL(String(url));
      urls.push(u.pathname + u.search);
      if (u.pathname.endsWith('/wait')) return new Response('{"ok":true}', { status: 200 });
      return new Response(JSON.stringify({ id: 'm1', state: 'stopping', region: 'sjc', instance_id: '01JVERSION', config: { image: 'i', metadata: {} } }), { status: 200 });
    }) as typeof fetch;
    const fly = new FlyHttp('t', { fetchImpl });
    const m = await fly.getMachine('ws-app', 'm1');
    expect(m).toMatchObject({ state: 'stopping', version: '01JVERSION' });
    await fly.waitMachine('ws-app', 'm1', 'stopped', 30, m!.version);
    expect(urls.at(-1)).toBe('/v1/apps/ws-app/machines/m1/wait?state=stopped&timeout=30&version=01JVERSION');
  });

  async function stoppedOnce(stopMs = 600) {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, []);
    const p = await startPool(stack, { limits: { maxRunning: 1 } });
    close = () => p.close();
    const made = await createCloudWorkspace(mac, spec());
    const workspaceId = made.workspaceId!;
    const machineId = stack.host.machines.byWorkspace(workspaceId)!.machineId;
    // Fly answers the stop at once, and the machine stays `stopping` for a while, refusing a start with 412.
    p.fly.stopDelayMs = stopMs;
    expect(await p.pool.stop(workspaceId, 'idle')).toBe(true);
    expect((await p.fly.getMachine(p.app, machineId))!.state).toBe('stopping');
    return { p, stack, workspaceId, machineId };
  }

  it('stop, then wake at once: the wake waits for `stopped` (pinned to the version), starts, and holds the slot meanwhile', async () => {
    const { p, stack, workspaceId, machineId } = await stoppedOnce();
    const audits = (event: string) => stack.host.store.audit().filter((e) => e.event === event);
    const waking = p.pool.wake(workspaceId);
    await until(() => audits('start-retry').length > 0, 5000, 'the wake met a stopping machine');
    // The slot is reserved while it waits: max_running 1 is full.
    expect(p.pool.runningIds()).toEqual(new Set([machineId]));
    expect(await waking).toBe(true);
    expect((await p.fly.getMachine(p.app, machineId))!.state).toBe('started');
    expect(audits('start-retry')[0]!.data).toMatchObject({ machine: machineId, attempt: 1, reason: 'stopping' });
    expect(p.fly.calls.some((c) => c.method === 'waitMachine' && (c.args as { state?: string; version?: string }).state === 'stopped' && (c.args as { version?: string }).version === `v${machineId}`)).toBe(true);
    expect(audits('start-refused')).toEqual([]);
    expect(audits('start-unknown')).toEqual([]);
  });

  it('a machine that never finishes stopping is refused after the bound, with a clear reason, and the slot stays taken', async () => {
    // Still `stopping` well past the start timeout.
    const { p, stack, workspaceId, machineId } = await stoppedOnce(60_000);
    (p.pool.opts as { startTimeoutS?: number }).startTimeoutS = 2;
    const t0 = Date.now();
    expect(await p.pool.wake(workspaceId)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(10_000);
    const refused = stack.host.store.audit().filter((e) => e.event === 'start-refused');
    expect(refused).toHaveLength(1);
    expect(String(refused[0]!.data.reason)).toMatch(/still stopping after \d+ tries in 2 s/);
    expect(stack.host.store.audit().filter((e) => e.event === 'start-retry').length).toBeGreaterThan(1);
    // Like any failed start: the reservation stays until a Fly read decides.
    expect(p.pool.runningIds().has(machineId)).toBe(true);
  });
});

describe('5. a wake never starts a machine after Lock or the budget stop (review of #609)', () => {
  let stack: CloudStack | undefined;
  let close: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await close?.();
    await stack?.close();
    stack = undefined;
    close = undefined;
  });

  async function waitingWake(clock?: () => number) {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, []);
    const phone = await addPhone(stack, mac);
    const p = await startPool(stack, { limits: { maxRunning: 2 }, ...(clock ? { now: clock } : {}) });
    close = () => p.close();
    const made = await createCloudWorkspace(mac, spec());
    const workspaceId = made.workspaceId!;
    const machineId = stack.host.machines.byWorkspace(workspaceId)!.machineId;
    const audits = (event: string) => stack!.host.store.audit().filter((e) => e.event === event);
    return { p, stack, phone, workspaceId, machineId, audits };
  }

  /** Stop the machine with Fly holding it in `stopping`, and start a wake that waits on it. */
  async function wakeOnStopping(w: Awaited<ReturnType<typeof waitingWake>>) {
    w.p.fly.stopDelayMs = 800;
    expect(await w.p.pool.stop(w.workspaceId, 'idle')).toBe(true);
    const waking = w.p.pool.wake(w.workspaceId);
    await until(() => w.audits('start-retry').length > 0, 5000, 'the wake is waiting on stopping');
    return { waking }; // not the promise itself: an async function would wait on it
  }

  const settled = async (w: Awaited<ReturnType<typeof waitingWake>>) => {
    // Past Fly's stop, and past any start the wake could still have sent.
    await new Promise((r) => setTimeout(r, 1500));
    return (await w.p.fly.getMachine(w.p.app, w.machineId))!.state;
  };

  it('Lock while the wake waits on `stopping`: the wake is cancelled and the machine stays stopped', async () => {
    const w = await waitingWake();
    const { waking } = await wakeOnStopping(w);
    const startsBefore = w.p.fly.calls.filter((c) => c.method === 'startMachine').length;
    const locked = await lockCloud(w.phone);
    expect(locked.hostConfirmed).toBe(true);
    expect(await waking).toBe(false);
    expect(await settled(w)).toBe('stopped');
    // No start went to Fly after Lock. (A locked host stops writing its audit log moments later, by design.)
    expect(w.p.fly.calls.filter((c) => c.method === 'startMachine').length).toBe(startsBefore);
    expect(w.p.pool.runningIds().has(w.machineId)).toBe(false);
  });

  it('the budget stop while the wake waits on `stopping`: the wake is cancelled and the machine stays stopped', async () => {
    let now = Date.UTC(2026, 11, 10, 12);
    const w = await waitingWake(() => now);
    now += 60 * 60_000;
    const { waking } = await wakeOnStopping(w);
    await new Promise((r) => setTimeout(r, 50));
    // An hour on Fly's clock against a 30-minute budget: the metering pass stops everything.
    w.p.pool.limits.maxMachineHours = 0.5;
    await w.p.pool.meter();
    expect(w.audits('budget-stop')).toHaveLength(1);
    expect(await waking).toBe(false);
    expect(await settled(w)).toBe('stopped');
    expect(w.audits('wake-cancelled').map((e) => e.data.reason)).toEqual(['the monthly machine-hour budget is reached']);
  });

  it('the gate also refuses in hold, and after a revoke of the machine’s project (or of all), not of another', async () => {
    const w = await waitingWake();
    const row = w.stack.host.machines.byWorkspace(w.workspaceId)!;
    const gate = wakeGate(w.p.pool, row);
    expect(gate()).toBeNull();
    w.stack.host.hold = true;
    expect(gate()).toBe('the cloud host is in hold');
    w.stack.host.hold = false;
    w.p.workspaces.onRevoked([{ project: '/other', name: 'K' }]);
    expect(gate()).toBeNull();
    w.p.workspaces.onRevoked([{ project: row.project, name: 'K' }]);
    expect(gate()).toBe('a key this project uses was revoked while this wake waited');
    const allGate = wakeGate(w.p.pool, row);
    w.p.workspaces.onRevoked([{ project: '', name: 'MCP' }]);
    expect(allGate()).toBe('a key this project uses was revoked while this wake waited');
  });

  it('a start already sent when Lock lists the machines: the wake stops the machine again itself', async () => {
    const w = await waitingWake();
    expect(await w.p.pool.stop(w.workspaceId, 'idle')).toBe(true);
    let send!: () => void;
    w.p.fly.holdStart.set(w.machineId, new Promise<void>((r) => (send = r)));
    const waking = w.p.pool.wake(w.workspaceId);
    await until(() => w.p.fly.calls.some((c) => c.method === 'startMachine'), 5000, 'the start went out');
    // Lock lists the machines while Fly has not acted on the start yet: this one is still stopped there.
    expect((await lockCloud(w.phone)).hostConfirmed).toBe(true);
    await until(() => w.audits('machines-stopped').length > 0, 5000, 'Lock stopped what was running');
    const stopsBefore = w.p.fly.calls.filter((c) => c.method === 'stopMachine').length;
    send();
    expect(await waking).toBe(false);
    expect(await settled(w)).toBe('stopped');
    // The late start landed, and the wake stopped the machine again itself.
    const after = w.p.fly.calls.slice(w.p.fly.calls.findIndex((c) => c.method === 'startMachine'));
    expect(after.filter((c) => c.method === 'stopMachine').length).toBeGreaterThan(0);
    expect(w.p.fly.calls.filter((c) => c.method === 'stopMachine').length).toBeGreaterThan(stopsBefore);
  });
});
