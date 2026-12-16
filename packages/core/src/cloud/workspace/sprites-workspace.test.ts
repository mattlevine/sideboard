import http from 'node:http';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { generateSigningKeyPair } from '../keys.js';
import { machineTokenHash, signLease } from '../host/launch-bearers.js';
import { BOOT_KEY_PATH, parseRekey, SPRITE_BOOT_DIR } from '../sprites/boot-key.js';
import { workspacePolicy } from '../sprites/egress.js';
import { bundleDigest, templateSetupScript } from '../sprites/template-setup.js';
import { verdict, type Packet } from '../testing/nft-eval.js';
import { gatewayPath, startGatewayRoute } from './gateway-route.js';
import { fsTypeOf, rekey } from './rekey.js';
import { dnatPort, parseLoopbackListeners, spritesRuleset } from './sprites-firewall.js';
import { runSpritesSupervisor, SPRITES_UIDS, type Child, type Sys } from './sprites-supervisor.js';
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
  const rules = spritesRuleset({ uids: SPRITES_UIDS, platformLoopback: [...parseLoopbackListeners(SS), { addr: '::1', port: dnatPort(S2FLY)!, proto: 'tcp' }], dialPort: dnatPort(S2DIAL) });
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
    expect(out(0, '172.16.0.5', 10809)).toBe('accept');
  });

  it('accepts nothing from outside the VM: the URL’s default http service reaches no dev server (SP check S2-41, in-process half)', () => {
    expect(verdict(rules, { uid: -1, daddr: '172.16.11.150', proto: 'tcp', dport: 8080, iif: 'eth0' }, 'input')).toBe('drop');
    expect(verdict(rules, { uid: -1, daddr: '127.0.0.1', proto: 'tcp', dport: 8080, iif: 'lo' }, 'input')).toBe('accept');
  });
});

function fakeSys(over: Partial<Sys> & { files?: Map<string, string>; mtimes?: Map<string, number> } = {}) {
  const runs: string[] = [];
  const spawned: { service: string; uid: number; caps: string[]; env: Record<string, string>; killed: boolean }[] = [];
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
    resolve: async () => '3.231.209.127',
    spawn: (service, uid, caps, env): Child => {
      const s = { service, uid, caps, env, killed: false };
      spawned.push(s);
      runs.push(`spawn ${service}`);
      return { kill: () => void (s.killed = true), onExit: () => {} };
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
    [`${SPRITE_BOOT_DIR}/workspace.json`, JSON.stringify({ workspaceId: 'ws_aaaaaaaaaaaa', hostUrl: 'wss://sbsp-host.fly.dev/v1/ws' })],
    [`${SPRITE_BOOT_DIR}/host.pub`, `${pin}\n`],
  ]);
}

describe('the supervisor inside a Sprite (§21.3, §21.9)', () => {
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
  it('a workspace’s policy allows names only, the host’s route included, then denies the rest (SP checks S2-8 and S2-18, in-process half)', () => {
    const rules = workspacePolicy(['registry.npmjs.org', 'api.anthropic.com', 'mcp.sideboard.internal', '*.githubusercontent.com'], 'wss://sbsp-host.fly.dev/v1/ws');
    expect(rules.at(-1)).toEqual({ action: 'deny', domain: '*' });
    expect(rules.map((r) => ('domain' in r ? r.domain : '?'))).toEqual(['*.githubusercontent.com', 'api.anthropic.com', 'registry.npmjs.org', 'sbsp-host.fly.dev', '*']);
    expect(rules.some((r) => 'address' in r)).toBe(false);
    expect(() => workspacePolicy(['10.0.0.1'], undefined)).toThrow(/address/);
    expect(() => workspacePolicy(['evil.example/path'], undefined)).toThrow(/not a host name/);
  });

  it('the template script checks the bundle’s pinned digest first and makes the four uids (SP check S2-4, in-process half)', () => {
    const digest = bundleDigest(Buffer.from('bundle'));
    const script = templateSetupScript({ path: '/tmp/sideboard-workspace.tgz', sha256: digest });
    expect(script.split('\n')[2]).toBe(`echo "${digest}  /tmp/sideboard-workspace.tgz" | sha256sum -c - >/dev/null`);
    for (const u of ['sideboard:10001', 'agent:10002', 'egress:10003', 'sbgw:10004']) expect(script).toContain(u);
    expect(script).not.toMatch(/fm2_|FlyV1|sbm_/);
    expect(() => templateSetupScript({ path: '/tmp/x.tgz', sha256: 'unpinned' })).toThrow(/pinned/);
  });
});
