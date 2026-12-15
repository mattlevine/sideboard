import { afterEach, describe, expect, it } from 'vitest';
import { createCloudWorkspace } from './client/client-flows.js';
import { FlyHttp } from './fly/fly-http.js';
import { FLY_EVENTS_LIMIT } from './fly/fly-workspaces.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { startPool } from './testing/pool-stack.js';
import { meteredMs } from './host/pool-meter.js';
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
    expect(output).toContain('ip6 hoplimit 255 icmpv6 type { nd-router-solicit, nd-neighbor-solicit, nd-neighbor-advert } accept');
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
    // Started then stopped in that millisecond: nothing after the checkpoint.
    expect(meteredMs([events[1]!, events[0]!, events[2]!], cp, month, t + 120_000)).toBe(60_000);
    // Only the start is left: the window may have lost events of that millisecond.
    expect(meteredMs([events[0]!], cp, month, t + 120_000)).toBeNull();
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
