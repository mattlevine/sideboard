import http from 'node:http';
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { generateSigningKeyPair } from '../keys.js';
import { machineTokenHash, signLease } from '../host/launch-bearers.js';
import { BOOT_KEY_PATH, parseRekey, SPRITE_BOOT_DIR } from '../sprites/boot-key.js';
import { workspacePolicy } from '../sprites/egress.js';
import { bundleDigest, TEMPLATE_INSTALL_STEP, templateSetupScript } from '../sprites/template-setup.js';
import { AGENT_COMMAND } from './wire.js';
import { spawnSync } from 'node:child_process';
import { verdict, type Packet } from '../testing/nft-eval.js';
import { cachedResolve, gatewayPath, inFakeRange, startGatewayRoute } from './gateway-route.js';
import { fsTypeOf, rekey } from './rekey.js';
import { dnatPort, parseLoopbackListeners, spritesRuleset } from './sprites-firewall.js';
import { runSpritesSupervisor, SPRITE_CA_ENV, spritesLayoutScript, SPRITES_UIDS, type Child, type Sys } from './sprites-supervisor.js';
import { platformCaEnv } from './entry.js';
import { platformResolvers } from './sprites-sys.js';
import { WORKSPACE_PATHS } from './wire.js';

/**
 * The workspace inside a Sprite (docs/system/self-hosted-cloud.md §21.3,
 * §21.5, §21.7, T3f): the gateway route, the firewall, the supervisor and
 * `sideboard-rekey`. In-process halves; the fixture runs the same on a real
 * Sprite (phase 3).
 */

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const CID = 'shRGK46kc2NP4rC6YDB-KA';
// From a real Sprite (§21.5): `ss -Hltnu` and the platform's DNAT tables.
const SS = ['udp   UNCONN 0      0          127.0.0.1:53         0.0.0.0:*', 'tcp   LISTEN 0      128        127.0.0.1:53         0.0.0.0:*', 'tcp   LISTEN 0      128        127.0.0.1:33233      0.0.0.0:*', 'tcp   LISTEN 0      128            [::1]:34235         [::]:*', 'tcp   LISTEN 0      511          0.0.0.0:8080       0.0.0.0:*'].join('\n');
const S2DIAL = 'table ip s2dial {\n\tchain output {\n\t\ttype nat hook output priority dstnat; policy accept;\n\t\tip daddr 198.18.0.0/15 meta l4proto tcp dnat to 127.0.0.1:44199\n\t}\n}';
const S2FLY = 'table ip6 s2fly {\n\tchain output {\n\t\ttype nat hook output priority dstnat; policy accept;\n\t\toifname "lo" ip6 saddr != fdaa::/16 ip6 daddr fdaa::/16 meta l4proto tcp dnat to [::1]:35311\n\t}\n}';

describe('the gateway route (uid sbgw, §21.5)', () => {
  it('looks sprite.internal up before forwarding, and forwards only to an answer in 198.18.0.0/15 (phase 3: the dialer resets an address it did not just hand out)', async () => {
    let hits = 0;
    const upstream = http.createServer((_req, res) => void (hits++, res.writeHead(200).end('{}')));
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    cleanup.push(() => new Promise((r) => upstream.close(() => r())));
    let lookups = 0;
    const route = await startGatewayRoute({ allowed: () => new Set([`custom_api/${CID}`]), upstream: { host: '127.0.0.1', port: (upstream.address() as AddressInfo).port }, resolve: async () => (lookups++, '127.0.0.1') }, { host: '127.0.0.1', port: 0 });
    cleanup.push(() => route.close());
    expect((await fetch(`http://127.0.0.1:${route.port}/v1/gateway/custom_api/${CID}/headers`)).status).toBe(502);
    expect([lookups, hits]).toEqual([1, 0]);
    expect(['198.18.0.1', '198.19.255.254'].map(inFakeRange)).toEqual([true, true]);
    expect(['198.20.0.1', '127.0.0.1', '10.0.0.1', '198.18.0.1.evil'].map(inFakeRange)).toEqual([false, false, false, false]);
    let t = 0;
    let asked = 0;
    const cached = cachedResolve(async () => (asked++, '198.18.0.1'), () => t);
    await cached();
    t = 5_000;
    await cached();
    t = 11_000;
    await cached();
    expect(asked).toBe(2);
  });

  it('forwards only allowed gateway paths; every control path, traversal and other connection is refused before sprite.internal (SP checks S2-17 and S2-40, in-process half)', async () => {
    const seen: string[] = [];
    const upstream = http.createServer((req, res) => {
      seen.push(`${req.method} ${req.url} host=${req.headers.host}`);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ path: req.url }));
    });
    await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', () => r()));
    cleanup.push(() => new Promise((r) => upstream.close(() => r())));
    const route = await startGatewayRoute({ allowed: () => new Set([`custom_api/${CID}`]), upstream: { host: '127.0.0.1', port: (upstream.address() as AddressInfo).port } }, { host: '127.0.0.1', port: 0 });
    cleanup.push(() => route.close());
    const get = async (path: string, method = 'GET') => (await fetch(`http://127.0.0.1:${route.port}${path}`, { method, body: method === 'POST' ? '{"mode":"suspend"}' : undefined })).status;
    expect(await get(`/v1/gateway/custom_api/${CID}/headers`)).toBe(200);
    expect(await get(`/v1/gateway/custom_api/${CID}/v1/messages?beta=1`, 'POST')).toBe(200);
    const refused = [
      ['/v1/self/stop', 'POST'],
      ['/checkpoint', 'POST'],
      ['/v1/self/keep-awake', 'POST'],
      ['/v1/self/automations/', 'POST'],
      ['/v1/mailbox/stats', 'GET'],
      ['/v1/gateway/list', 'GET'],
      [`/v1/gateway/custom_api/${CID}/../../../self/stop`, 'POST'],
      [`/v1/gateway/custom_api/${CID}/%2e%2e/%2e%2e/checkpoint`, 'POST'],
      [`/v1/gateway/custom_api/${CID}//x`, 'GET'],
      [`/v1/gateway/custom_api/${CID}\\..\\..\\checkpoint`, 'GET'],
      ['/v1/gateway/custom_api/AAAAAAAAAAAAAAAAAAAAAA/headers', 'GET'],
      ['/v1/gateway/anthropic/AAAA/v1/messages', 'POST'],
    ] as const;
    for (const [path, method] of refused) expect([path, await get(path, method)]).toEqual([path, 403]);
    expect(seen.every((l) => l.includes(`/v1/gateway/custom_api/${CID}/`) && l.endsWith('host=sprite.internal'))).toBe(true);
    expect(seen).toHaveLength(2);
    // The parser alone, for the raw forms fetch would normalize before sending.
    for (const raw of ['/v1/gateway/custom_api/x/../../self/stop', '/v1/gateway/custom_api/x/./y', '/v1/gateway/./custom_api/x/y']) expect(gatewayPath(raw, new Set(['custom_api/x']))).toBeNull();
  });
});

describe('the firewall inside a Sprite (§21.5, T3f)', () => {
  const LINK = { addr: '198.18.0.3', port: 8791 };
  const rules = spritesRuleset({ uids: SPRITES_UIDS, platformLoopback: [...parseLoopbackListeners(SS), { addr: '::1', port: dnatPort(S2FLY)!, proto: 'tcp' }], dialPort: dnatPort(S2DIAL), link: LINK });
  const { sideboard, agent, egress, sbgw } = SPRITES_UIDS;
  const out = (uid: number, daddr: string, dport: number, more: Partial<Packet> = {}) => verdict(rules, { uid, daddr, dport, proto: 'tcp', ...more });

  it('reads the platform’s loopback listeners and DNAT targets from a real Sprite’s output', () => {
    expect(dnatPort(S2DIAL)).toBe(44199);
    expect(dnatPort(S2FLY)).toBe(35311);
    expect(parseLoopbackListeners(SS)).toEqual([
      { addr: '127.0.0.1', port: 53, proto: 'udp' },
      { addr: '127.0.0.1', port: 53, proto: 'tcp' },
      { addr: '127.0.0.1', port: 33233, proto: 'tcp' },
      { addr: '::1', port: 34235, proto: 'tcp' },
    ]);
  });

  it('agent, sideboard and egress never reach sprite.internal, its DNAT target, the 6PN proxy or another platform listener; sbgw reaches only sprite.internal (SP checks S2-17 and S2-40, in-process half)', () => {
    for (const uid of [agent, sideboard, egress]) {
      expect(out(uid, '127.0.0.1', 44199, { origDaddr: '198.18.0.1', origDport: 80 })).toBe('drop');
      expect(out(uid, '127.0.0.1', 44199)).toBe('drop');
      expect(out(uid, '::1', 35311)).toBe('drop');
      expect(out(uid, '127.0.0.1', 33233)).toBe('drop');
      expect(out(uid, '::1', 34235)).toBe('drop');
      expect(out(uid, 'fdaa::3', 53)).toBe('drop');
    }
    // What the filter hook sees for sbgw → sprite.internal:80: the DNATed 127.0.0.1:44199, with the original tuple.
    expect(out(sbgw, '127.0.0.1', 44199, { origDaddr: '198.18.0.1', origDport: 80 })).toBe('accept');
    expect(out(sbgw, '127.0.0.1', 44199)).toBe('drop'); // straight to the DNAT target, not through sprite.internal
    expect(out(sbgw, '127.0.0.1', 44199, { origDaddr: '198.18.0.1', origDport: 8080 })).toBe('drop'); // a service grant's port
    expect(out(sbgw, '1.1.1.1', 443)).toBe('drop');
    expect(out(sbgw, '127.0.0.1', 3000, { oif: 'lo' })).toBe('drop');
    // The platform resolver, to look sprite.internal up (a fake-IP name); no other resolver.
    expect(verdict(rules, { uid: sbgw, daddr: '127.0.0.1', proto: 'udp', dport: 53 })).toBe('accept');
    expect(verdict(rules, { uid: sbgw, daddr: '1.1.1.1', proto: 'udp', dport: 53 })).toBe('drop');
  });

  it('agent: only the stub, the proxy, the gateway route and its own loopback; never the platform resolver or the network (SP checks S2-8 and S2-10, in-process half)', () => {
    expect(verdict(rules, { uid: agent, daddr: '127.0.0.53', proto: 'udp', dport: 53 })).toBe('accept');
    expect(verdict(rules, { uid: agent, daddr: '127.0.0.1', proto: 'udp', dport: 53 })).toBe('drop');
    expect(out(agent, '127.10.0.1', 443)).toBe('accept');
    expect(out(agent, '127.10.0.2', 80)).toBe('accept');
    expect(out(agent, '127.0.0.1', 3000)).toBe('accept');
    for (const [addr, port] of [['8.8.8.8', 443], ['1.1.1.1', 853], ['140.82.112.3', 22], ['172.16.0.5', 10809]] as const) expect(out(agent, addr, port)).toBe('drop');
    // sideboard and egress: the platform resolver and HTTPS; only egress has HTTP. Root keeps its network (the disk is NBD).
    expect(verdict(rules, { uid: sideboard, daddr: '127.0.0.1', proto: 'udp', dport: 53 })).toBe('accept');
    expect(out(sideboard, '3.231.209.127', 443)).toBe('accept');
    expect(out(sideboard, '3.231.209.127', 80)).toBe('drop');
    expect(out(egress, '93.184.215.14', 80)).toBe('accept');
    // Private, link-local and metadata addresses are dropped here too, whatever name led to them.
    for (const addr of ['10.0.0.1', '169.254.169.254', '172.16.0.5', '192.168.1.1', '100.64.0.1', 'fd00::1', 'fe80::1', '2002:a00:1::1']) {
      for (const [uid, port] of [[sideboard, 443], [egress, 443], [egress, 80]] as const) expect(out(uid, addr, port), `${uid} ${addr}:${port}`).toBe('drop');
    }
    expect(out(egress, '2606:4700::6810:1', 443)).toBe('accept');
    expect(out(0, '172.16.0.5', 10809)).toBe('accept');
  });

  it('sideboard and egress reach the host’s link (its boot address, 8791) and nothing else the service proxy offers; agent and sbgw never (§21.24) (SP checks S2-2 and H-4, in-process half)', () => {
    // What the filter hook sees after the platform's DNAT: the dial target, with the original tuple naming the link's fake IP.
    const toLink = { origDaddr: LINK.addr, origDport: LINK.port };
    expect(out(sideboard, '127.0.0.1', 44199, toLink)).toBe('accept');
    expect(out(egress, '127.0.0.1', 44199, toLink)).toBe('accept');
    expect(out(agent, '127.0.0.1', 44199, toLink)).toBe('drop');
    expect(out(sbgw, '127.0.0.1', 44199, toLink)).toBe('drop');
    // Another port on the link's address, or the link's port on another grant's address: still dropped.
    expect(out(sideboard, '127.0.0.1', 44199, { origDaddr: LINK.addr, origDport: 22 })).toBe('drop');
    expect(out(sideboard, '127.0.0.1', 44199, { origDaddr: '198.18.0.4', origDport: LINK.port })).toBe('drop');
    expect(out(sideboard, '127.0.0.1', 44199, { origDaddr: '198.18.0.2', origDport: 80 })).toBe('drop'); // sprite.internal
    // Without a link in the spec (the rule this change adds), the host is unreachable.
    const none = spritesRuleset({ uids: SPRITES_UIDS, platformLoopback: parseLoopbackListeners(SS), dialPort: dnatPort(S2DIAL), link: null });
    expect(verdict(none, { uid: sideboard, daddr: '127.0.0.1', proto: 'tcp', dport: 44199, ...toLink })).toBe('drop');
    // Only a service-proxy address can be the link.
    expect(() => spritesRuleset({ uids: SPRITES_UIDS, platformLoopback: [], dialPort: null, link: { addr: '10.0.0.1', port: 8791 } })).toThrow(/not a service-grant address/);
  });

  it('gives a run’s command the proxy and the stub resolver, and nothing else on loopback or outside', () => {
    const { runner } = SPRITES_UIDS;
    expect(out(runner, '127.10.0.1', 443)).toBe('accept');
    expect(out(runner, '127.0.0.53', 53)).toBe('accept');
    expect(out(runner, '127.0.0.1', 8791)).toBe('drop');
    expect(out(runner, '93.184.216.34', 443)).toBe('drop');
  });

  it('accepts nothing from outside the VM: the URL’s default http service reaches no dev server (SP check S2-41, in-process half)', () => {
    expect(verdict(rules, { uid: -1, daddr: '172.16.11.150', proto: 'tcp', dport: 8080, iif: 'eth0' }, 'input')).toBe('drop');
    expect(verdict(rules, { uid: -1, daddr: '127.0.0.1', proto: 'tcp', dport: 8080, iif: 'lo' }, 'input')).toBe('accept');
  });
});

function fakeSys(over: Partial<Sys> & { files?: Map<string, string>; mtimes?: Map<string, number> } = {}) {
  const runs: string[] = [];
  const spawned: { service: string; uid: number; caps: string[]; env: Record<string, string>; killed: boolean; exit(code: number | null): void }[] = [];
  const ticks: (() => void)[] = [];
  let exited: number | null = null;
  let clock = 1_000_000;
  const files = over.files ?? new Map<string, string>();
  const mtimes = over.mtimes ?? new Map<string, number>([[BOOT_KEY_PATH, 1]]);
  const sys: Sys = {
    isRoot: () => true,
    env: (n) => ({ SPRITE_NAME: 'sbsp-ws-w-aaaaaaaa-bbbbbbbbbb' })[n as 'SPRITE_NAME'],
    run: (cmd, args) => {
      runs.push(`${cmd} ${args.join(' ')}`);
      if (cmd === 'ss') return SS;
      if (cmd === 'nft' && args[3] === 's2dial') return S2DIAL;
      if (cmd === 'nft' && args[3] === 's2fly') return S2FLY;
      return '';
    },
    read: (p) => files.get(p) ?? null,
    mtime: (p) => mtimes.get(p) ?? null,
    now: () => clock,
    resolve: async () => '198.18.0.3',
    spawn: (service, uid, caps, env): Child => {
      const exits: ((code: number | null) => void)[] = [];
      const s = { service, uid, caps, env, killed: false, exit: (code: number | null) => exits.forEach((fn) => fn(code)) };
      spawned.push(s);
      runs.push(`spawn ${service}`);
      // As with SIGKILL, the exit arrives after the kill returns.
      return { kill: () => void ((s.killed = true), queueMicrotask(() => s.exit(null))), onExit: (fn) => void exits.push(fn) };
    },
    every: (_ms, fn) => void ticks.push(fn),
    sleep: async (ms) => void (clock += ms),
    exit: (code) => void (exited = code),
    log: () => {},
    ...over,
  };
  return { sys, runs, spawned, tick: (ms: number) => ((clock += ms), ticks.forEach((t) => t())), files, mtimes, exited: () => exited };
}

function bootFiles(pin: string): Map<string, string> {
  return new Map([
    [`${SPRITE_BOOT_DIR}/workspace.json`, JSON.stringify({ workspaceId: 'ws_aaaaaaaaaaaa', hostAddress: 'link--sbsp-host--default.sprite.internal', hostPort: 8791 })],
    [`${SPRITE_BOOT_DIR}/host.pub`, `${pin}\n`],
  ]);
}

describe('the supervisor inside a Sprite (§21.3, §21.9)', () => {
  it('links an automation’s checkout at its Mac path before any service starts, and starts without one that is not a Mac folder', async () => {
    const host = generateSigningKeyPair();
    const boot = (macPath: string) => {
      const files = bootFiles(host.publicKey);
      const at = `${SPRITE_BOOT_DIR}/workspace.json`;
      files.set(at, JSON.stringify({ ...JSON.parse(files.get(at)!), promptAutomation: { id: 'p1', macPath, sealed: false } }));
      return fakeSys({ files });
    };
    const f = boot('/Users/alex/code/widgets');
    await runSpritesSupervisor(f.sys, { firstLeaseMs: 60_000 });
    const linked = f.runs.findIndex((r) => r.includes("ln -s '/work/checkout'"));
    expect(linked).toBeGreaterThan(-1);
    expect(linked).toBeLessThan(f.runs.indexOf('spawn host'));
    const off = boot('/etc/cron.d/x');
    await runSpritesSupervisor(off.sys, { firstLeaseMs: 60_000 });
    expect(off.runs.some((r) => r.includes('ln -s'))).toBe(false);
    expect(off.spawned.map((s) => s.service)).toContain('host');
  });

  it('lets sideboard and egress reach exactly the address the host’s link name resolved to, hands that address to the services, and refuses a link outside the service proxy (§21.24)', async () => {
    const host = generateSigningKeyPair();
    const f = fakeSys({ files: bootFiles(host.publicKey) });
    let ruleset = '';
    const run = f.sys.run;
    f.sys.run = (cmd, args, input) => ((cmd === 'nft' && args[0] === '-f' ? (ruleset = input ?? '') : ''), run(cmd, args, input));
    await runSpritesSupervisor(f.sys, { firstLeaseMs: 60_000 });
    expect(ruleset).toContain('ct original ip daddr 198.18.0.3 ct original proto-dst 8791 accept');
    expect(f.spawned.find((sp) => sp.service === 'host')!.env.SIDEBOARD_WS_HOST_ADDR).toBe('198.18.0.3');
    const off = fakeSys({ files: bootFiles(host.publicKey), resolve: async () => '3.231.209.127' });
    await expect(runSpritesSupervisor(off.sys, { firstLeaseMs: 60_000 })).rejects.toThrow(/not a service-grant address/);
    expect(off.spawned).toHaveLength(0);
  });

  it('turns swap off and installs the firewall and the socket lock before any service; services carry no token (SP checks S2-17 and S2-4, in-process half)', async () => {
    const host = generateSigningKeyPair();
    const f = fakeSys({ files: bootFiles(host.publicKey) });
    await runSpritesSupervisor(f.sys, { firstLeaseMs: 60_000 });
    const at = (prefix: string) => f.runs.findIndex((r) => r.startsWith(prefix));
    expect(at('swapoff -a')).toBe(0);
    expect(at('nft -f -')).toBeLessThan(at('spawn'));
    expect(at('chmod 0600 /.sprite/api.sock')).toBeLessThan(at('spawn'));
    expect(f.spawned.map((s) => [s.service, s.uid])).toEqual([
      ['egress', SPRITES_UIDS.egress],
      ['gateway', SPRITES_UIDS.sbgw],
      ['host', SPRITES_UIDS.sideboard],
    ]);
    expect(f.spawned.every((s) => !s.caps.includes('net_admin'))).toBe(true);
    expect(JSON.stringify(f.spawned.map((s) => s.env))).not.toMatch(/fm2_|FlyV1|sbm_/);
  });

  it('starts nothing until the host has rekeyed this boot, and refuses to start without the sprite.internal DNAT to fence (SP check S2-40, in-process half)', async () => {
    const host = generateSigningKeyPair();
    const waiting = fakeSys({ files: bootFiles(host.publicKey), mtimes: new Map() });
    await expect(runSpritesSupervisor(waiting.sys, { keyWaitMs: 1000 })).rejects.toThrow(/never rekeyed/);
    expect(waiting.spawned).toHaveLength(0);
    const noDial = fakeSys({ files: bootFiles(host.publicKey), run: (cmd, args) => (cmd === 'ss' ? SS : cmd === 'nft' && args[3] === 's2fly' ? S2FLY : '') });
    await expect(runSpritesSupervisor(noDial.sys)).rejects.toThrow(/DNAT target/);
    expect(noDial.spawned).toHaveLength(0);
  });

  it('cold-stops the Sprite itself when no valid lease is held, whatever keeps it awake (SP check S2-27, in-process half)', async () => {
    const host = generateSigningKeyPair();
    const sprite = 'sbsp-ws-w-aaaaaaaa-bbbbbbbbbb';
    const f = fakeSys({ files: bootFiles(host.publicKey) });
    await runSpritesSupervisor(f.sys, { firstLeaseMs: 60_000 });
    f.files.set(WORKSPACE_PATHS.lease, JSON.stringify(signLease(host.secretKey, { machineId: sprite, until: f.sys.now() + 300_000, boot: 'b' })));
    f.tick(120_000);
    expect(f.exited()).toBeNull();
    // A lease for another Sprite, or one signed by another key, is no lease.
    f.files.set(WORKSPACE_PATHS.lease, JSON.stringify(signLease(generateSigningKeyPair().secretKey, { machineId: sprite, until: f.sys.now() + 300_000, boot: 'b' })));
    f.tick(1000);
    expect(f.runs.some((r) => r.includes('sprite-env stop --cold'))).toBe(true);
    expect(f.spawned.every((s) => s.killed)).toBe(true);
    expect(f.exited()).toBe(0);
  });

  it('restarts the services on the new pair when the host rekeys a resumed Sprite (SP check X-2, fake sprites)', async () => {
    const host = generateSigningKeyPair();
    const f = fakeSys({ files: bootFiles(host.publicKey) });
    await runSpritesSupervisor(f.sys, { firstLeaseMs: 600_000 });
    f.mtimes.set(BOOT_KEY_PATH, 2);
    f.tick(1000);
    expect(f.spawned).toHaveLength(6);
    expect(f.spawned.slice(0, 3).every((s) => s.killed)).toBe(true);
  });
});

describe('the supervisor on a real Sprite (phase 3 findings)', () => {
  const settle = () => new Promise((r) => setTimeout(r, 0));

  it('a service that keeps failing restarts with backoff, and the restart’s own kills restart nothing', async () => {
    const host = generateSigningKeyPair();
    const f = fakeSys({ files: bootFiles(host.publicKey) });
    await runSpritesSupervisor(f.sys, { firstLeaseMs: 600_000 });
    const t0 = f.sys.now();
    for (let i = 0; i < 6; i++) {
      f.spawned.at(-1)!.exit(1);
      await settle();
    }
    // One generation per crash: without the guard, each killed sibling's exit started another (hundreds a second).
    expect(f.spawned).toHaveLength(3 * 7);
    expect(f.sys.now() - t0).toBeGreaterThanOrEqual(2000 + 4000 + 8000 + 16000);
  });

  it('makes the lease dir `sideboard` writes, the store, checkout and home, the taint marker and the creds tmpfs before any service', async () => {
    const host = generateSigningKeyPair();
    const f = fakeSys({ files: bootFiles(host.publicKey) });
    await runSpritesSupervisor(f.sys, { firstLeaseMs: 600_000 });
    const layout = f.runs.findIndex((r) => r.startsWith('sh -c set -eu'));
    expect(layout).toBeGreaterThan(f.runs.findIndex((r) => r.startsWith('nft -f -')));
    expect(layout).toBeLessThan(f.runs.findIndex((r) => r.startsWith('spawn')));
    // The stub replaces the resolv.conf link; writing through it once wiped the platform's own per-boot file.
    expect(f.runs).toContain('sh -c rm -f /etc/resolv.conf && printf "nameserver 127.0.0.53\\noptions ndots:0\\n" > /etc/resolv.conf');
    const script = spritesLayoutScript(SPRITES_UIDS, 1);
    expect(script).toContain(`/run/sideboard/lease:${SPRITES_UIDS.sideboard}:755`);
    expect(script).toContain(`${WORKSPACE_PATHS.store}:${SPRITES_UIDS.sideboard}:700`);
    expect(script).toContain(`mount -t tmpfs -o size=16m,mode=0700,uid=${SPRITES_UIDS.agent},gid=${SPRITES_UIDS.agent} tmpfs ${WORKSPACE_PATHS.creds}`);
    expect(script).toContain(WORKSPACE_PATHS.taint);
  });

  it('hands the platform CA variables to the services and, on Sprites only, to each harness (the outer wss:// failed without them)', async () => {
    const host = generateSigningKeyPair();
    const f = fakeSys({ files: bootFiles(host.publicKey) });
    await runSpritesSupervisor(f.sys, { firstLeaseMs: 600_000 });
    for (const sp of f.spawned) expect(sp.env.NODE_EXTRA_CA_CERTS).toBe('/.fly/run/egress/extra-ca.pem');
    expect(platformCaEnv({ SIDEBOARD_WS_SPRITES: '1', ...SPRITE_CA_ENV, FLY_API_TOKEN: 'x' })).toEqual(SPRITE_CA_ENV);
    expect(platformCaEnv({ ...SPRITE_CA_ENV })).toEqual({});
  });

  it('resolves the host through the platform’s resolver, never the stub resolv.conf it wrote', () => {
    expect(platformResolvers('nameserver 127.0.0.1\n')).toEqual(['127.0.0.1']);
    expect(platformResolvers('nameserver 10.1.2.3\n')).toEqual(['10.1.2.3']);
    expect(platformResolvers('nameserver 127.0.0.53\noptions ndots:0\n')).toEqual(['127.0.0.1']);
  });

  it('rekey leaves the boot dir 0750, so only group sbsvc reaches the key and token', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-rekey-dir-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    chmodSync(dir, 0o700);
    rekey({ sprite: 'sbsp-ws-w-a', bootDir: dir, chown: false, mounts: `tmpfs ${dir} tmpfs rw 0 0\n` });
    expect(statSync(dir).mode & 0o777).toBe(0o750);
  });
});

describe('the template’s package install (review rerun)', () => {
  // The production step, run by sh against stub tools: a failed install must stop the setup, never report it ready.
  const run = (o: { update: number; install: number; tools: string[] }) => {
    const bin = mkdtempSync(join(tmpdir(), 'sbsp-apt-'));
    cleanup.push(() => rmSync(bin, { recursive: true, force: true }));
    const stub = (name: string, body: string) => (writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`), chmodSync(join(bin, name), 0o755));
    stub('apt-get', `[ "$1" = update ] && exit ${o.update}; exit ${o.install}`);
    stub('sleep', 'exit 0');
    stub('tail', 'exit 0');
    for (const t of o.tools) stub(t, 'exit 0');
    return spawnSync('/bin/sh', ['-eu', '-c', TEMPLATE_INSTALL_STEP], { env: { PATH: bin }, encoding: 'utf8' });
  };
  it('stops on a failed update or install, and on a missing tool; passes only with every tool the supervisor runs', () => {
    expect(run({ update: 100, install: 0, tools: ['nft', 'setpriv', 'visudo', 'sudo'] })).toMatchObject({ status: 1, stderr: expect.stringMatching(/apt-get update failed/) });
    expect(run({ update: 0, install: 100, tools: ['nft', 'setpriv', 'visudo', 'sudo'] })).toMatchObject({ status: 1, stderr: expect.stringMatching(/apt-get install failed/) });
    expect(run({ update: 0, install: 0, tools: ['setpriv', 'visudo', 'sudo'] })).toMatchObject({ status: 1, stderr: expect.stringMatching(/nft is missing/) });
    expect(run({ update: 0, install: 0, tools: ['nft', 'setpriv', 'visudo', 'sudo'] }).status).toBe(0);
    expect(templateSetupScript({ path: '/tmp/x.tgz', sha256: bundleDigest(Buffer.from('b')) })).toContain(TEMPLATE_INSTALL_STEP);
  });
});

describe('sideboard-rekey (§21.3)', () => {
  it('writes this boot’s key and token to tmpfs only, 0640, and prints only the public key and the token’s hash (SP check S2-16, in-process half)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-rekey-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const mounts = `tmpfs ${dir} tmpfs rw 0 0\n/dev/nbd0 / ext4 rw 0 0\n`;
    const line = rekey({ sprite: 'sbsp-ws-w-a', bootDir: dir, chown: false, mounts });
    const pin = parseRekey(line, 'sbsp-ws-w-a');
    const token = readFileSync(join(dir, 'machine-token'), 'utf8').trim();
    expect(machineTokenHash(token)).toBe(pin.tokenHash);
    expect(line).not.toContain(token);
    expect(line).not.toContain(readFileSync(join(dir, 'boot.key'), 'utf8').trim());
    expect(statSync(join(dir, 'boot.key')).mode & 0o777).toBe(0o640);
    // On a disk (what a checkpoint keeps), it refuses.
    expect(() => rekey({ sprite: 'sbsp-ws-w-a', bootDir: dir, chown: false, mounts: '/dev/nbd0 / ext4 rw 0 0\n' })).toThrow(/not tmpfs/);
    expect(fsTypeOf('/run/sideboard/boot', 'tmpfs /run tmpfs rw 0 0\n/dev/nbd0 / ext4 rw 0 0\n')).toBe('tmpfs');
  });
});

describe('the platform policy and the template (§21.3, §21.5)', () => {
  it('a workspace’s policy is one allow-everything rule, not an empty policy, with no address rules (SP checks S2-8 and S2-18, in-process half; §21.5)', () => {
    expect(workspacePolicy()).toEqual([{ action: 'allow', domain: '*' }]);
  });

  it('a sealed run’s policy allows its names and nothing else', () => {
    expect(workspacePolicy(['status.example.com', 'api.anthropic.com'])).toEqual([
      { action: 'allow', domain: 'status.example.com' },
      { action: 'allow', domain: 'api.anthropic.com' },
      { action: 'deny', domain: '*' },
    ]);
  });

  it('the template script checks the bundle’s pinned digest first and makes the four uids (SP check S2-4, in-process half)', () => {
    const digest = bundleDigest(Buffer.from('bundle'));
    const script = templateSetupScript({ path: '/tmp/sideboard-workspace.tgz', sha256: digest });
    expect(script.split('\n')[2]).toBe(`echo "${digest}  /tmp/sideboard-workspace.tgz" | sha256sum -c - >/dev/null`);
    for (const u of ['sideboard:10001', 'agent:10002', 'egress:10003', 'sbgw:10004']) expect(script).toContain(u);
    expect(script).not.toMatch(/fm2_|FlyV1|sbm_/);
    expect(() => templateSetupScript({ path: '/tmp/x.tgz', sha256: 'unpinned' })).toThrow(/pinned/);
  });

  it('what a real Sprite refuses or drops is not in the template or the ruleset (phase 3): no nft `log`, no sudo `syslog`, SPRITE_NAME set past sudo', () => {
    // The Sprite kernel has no nft log expression (the whole ruleset fails to load), sudo-rs refuses `syslog`, and the service's sudo resets the env.
    expect(spritesRuleset({ uids: SPRITES_UIDS, platformLoopback: parseLoopbackListeners(SS), dialPort: dnatPort(S2DIAL), link: { addr: '198.18.0.3', port: 8791 } })).not.toMatch(/\blog\b/);
    const script = templateSetupScript({ path: '/tmp/sideboard-workspace.tgz', sha256: bundleDigest(Buffer.from('bundle')) });
    expect(script).not.toMatch(/!syslog/);
    expect(script).toContain('export SPRITE_NAME="$(cat /proc/sys/kernel/hostname)"');
    expect(script).toMatch(/installs\/node\/\*\/bin\/node/);
    // It uses the sudo rule once, as the host does, before the template is saved.
    expect(script).toContain(`sudo -n -u agent -- ${AGENT_COMMAND.join(' ')}) >/dev/null || {`);
    // That run is `git --version`, so a missing git is said as itself first, not as a broken rule.
    expect(script.indexOf('echo "git not found"')).toBeGreaterThan(0);
    expect(script.indexOf('echo "git not found"')).toBeLessThan(script.indexOf('cannot run commands as agent'));
  });
});
