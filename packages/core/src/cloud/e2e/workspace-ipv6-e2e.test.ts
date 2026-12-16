import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import { generateSigningKeyPair } from '../keys.js';
import { newMachineToken } from '../host/launch-bearers.js';
import type { WorkspaceBoot } from '../workspace/wire.js';
import { STACK_PROTOCOL } from '../workspace/wire.js';

/**
 * The workspace firewall over IPv6 (docs/system/self-hosted-cloud.md §16,
 * "S2 on the Fly fixture"). Fly's 6PN is IPv6; the S2a e2e is IPv4, so it
 * never saw the ruleset drop neighbor discovery, which on Fly cut a
 * workspace off its private network about two minutes after boot.
 *
 * A Docker network with IPv6 only between containers: a listener stands in
 * for the cloud host's 8791 at its IPv6 address, and a workspace container
 * runs the real supervisor and nftables with that address as its host. The
 * helper shortens the workspace's neighbor timers so a cached entry goes
 * stale within seconds and must be confirmed by a unicast probe, as Fly's
 * router (`fe80::1`) does after the cache expires. As on Fly, the neighbor is
 * link-local: the stand-in is reached at its `fe80::` address. ND goes out
 * only to the link (a solicitation to the stand-in's global address is
 * refused), and nothing else of ICMPv6 is let through: no echo either way,
 * no inbound connection.
 *
 *   CLOUD_SEC_E2E=1 CLOUD_SEC_WS_IMAGE=sideboard-workspace:dev \
 *     pnpm --filter @sideboard-ai/core exec vitest run src/cloud/e2e/workspace-ipv6-e2e.test.ts
 */

const RUN = process.env.CLOUD_SEC_E2E === '1';
const IMAGE = process.env.CLOUD_SEC_WS_IMAGE || 'sideboard-workspace:dev';
const PORT = 8791;
const run = promisify(execFile);

function docker(...args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 }).trim();
}

async function as(container: string, user: string, script: string, timeoutMs = 30_000): Promise<{ code: number; out: string }> {
  try {
    const { stdout } = await run('docker', ['exec', '--user', user, container, 'sh', '-c', script], { encoding: 'utf8', timeout: timeoutMs });
    return { code: 0, out: stdout.trim() };
  } catch (err) {
    const e = err as { code?: number | string; stdout?: string; stderr?: string };
    return { code: typeof e.code === 'number' ? e.code : 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}`.trim() };
  }
}

/** A TCP connect from inside a container: OPEN, TIMEOUT, or the error code (EHOSTUNREACH when neighbor discovery failed). */
async function connect(container: string, user: string, host: string, port: number, ms: number): Promise<string> {
  const r = await as(container, user, `node -e "const s=require('net').connect({host:'${host}',port:${port},family:6});s.setTimeout(${ms});s.on('connect',()=>{console.log('OPEN');process.exit(0)});s.on('timeout',()=>{console.log('TIMEOUT');process.exit(1)});s.on('error',e=>{console.log(e.code);process.exit(1)})"`, ms + 10_000);
  return r.out.split('\n').at(-1) ?? '';
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A container's link-local address on eth0, from /proc/net/if_inet6 (scope 20). */
async function linkLocal(container: string): Promise<string> {
  const line = (await as(container, 'root', "grep ' 20 .* eth0$' /proc/net/if_inet6 | head -1")).out;
  const hex = line.split(/\s+/)[0] ?? '';
  if (hex.length !== 32) throw new Error(`no link-local address on ${container}: ${line}`);
  return hex.match(/.{4}/g)!.map((g) => g.replace(/^0+(?=.)/, '')).join(':').replace(/(^|:)0(:0)+(:|$)/, '::');
}

/**
 * One neighbor solicitation from a raw ICMPv6 socket (root), hop limit 255, with our link-layer address:
 * `{sent, na}`. `sent` is the send's error when the firewall drops it; `na` is whether an advertisement
 * for the target came back within the given seconds.
 */
const NS_PROBE = `import json, socket, struct, sys, time
dst, target, ifname, secs = sys.argv[1], sys.argv[2], sys.argv[3], float(sys.argv[4])
idx = socket.if_nametoindex(ifname)
mac = bytes.fromhex(open('/sys/class/net/%s/address' % ifname).read().strip().replace(':', ''))
s = socket.socket(socket.AF_INET6, socket.SOCK_RAW, socket.IPPROTO_ICMPV6)
s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_UNICAST_HOPS, 255)
s.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_MULTICAST_HOPS, 255)
s.settimeout(0.3)
tgt = socket.inet_pton(socket.AF_INET6, target)
pkt = struct.pack('!BBHI', 135, 0, 0, 0) + tgt + struct.pack('!BB', 1, 1) + mac
try:
    s.sendto(pkt, (dst, 0, 0, idx))
    sent = 'sent'
except OSError as e:
    sent = e.strerror or str(e)
na = False
end = time.time() + secs
while time.time() < end:
    try:
        data, _ = s.recvfrom(1500)
    except socket.timeout:
        continue
    if data[0] == 136 and data[8:24] == tgt:
        na = True
        break
print(json.dumps({'sent': sent, 'na': na}))
`;

describe.skipIf(!RUN)('workspace firewall over IPv6: neighbor discovery, and nothing else (S2 checks 2 and 9, docker v6)', () => {
  const id = randomBytes(3).toString('hex');
  const network = `wsv6-${id}`;
  const subnet = `fd5b:${randomBytes(2).toString('hex')}:${randomBytes(2).toString('hex')}::/64`;
  const listener = `wsv6-host-${id}`;
  const ws = `wsv6-ws-${id}`;
  const dir = mkdtempSync(join(tmpdir(), 'wsv6-'));
  const results: Record<string, unknown> = {};

  afterAll(() => {
    try {
      const root = join(import.meta.dirname, '..', '..', '..', '..', '..', '.context', 'cloud-sec');
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, 'ipv6-e2e-results.json'), `${JSON.stringify(results, null, 2)}\n`);
      writeFileSync(join(root, `${ws}.log`), execFileSync('sh', ['-c', `docker logs ${ws} 2>&1`], { encoding: 'utf8' }));
    } catch {
      // no container
    }
    for (const c of [ws, listener]) {
      try {
        docker('rm', '-f', c);
      } catch {
        // gone
      }
    }
    try {
      docker('network', 'rm', network);
    } catch {
      // gone
    }
    rmSync(dir, { recursive: true, force: true });
  });

  it('reaches the host’s 8791 over IPv6 past neighbor-cache expiry, sends ND only on the link, and still drops echo and inbound connections', async () => {
    docker('network', 'create', '--ipv6', '--subnet', subnet, network);
    // The host's stand-in: a plain TCP listener on [::]:8791 (the workspace's TLS client resets it; that must not end it).
    docker('run', '-d', '--name', listener, '--network', network, '--entrypoint', 'node', IMAGE, '-e', `require('net').createServer((s)=>{s.on('error',()=>{});s.end('ok\\n')}).listen(${PORT},'::')`);
    const hostGlobal = JSON.parse(docker('inspect', listener))[0].NetworkSettings.Networks[network].GlobalIPv6Address as string;
    expect(hostGlobal).toMatch(/^fd5b:/);
    // On Fly the workspace's only neighbor is its router, `fe80::1`: the host is reached through it. Here the host
    // stand-in is reached at its link-local address, so every ND exchange is with a link-local neighbor, as on Fly.
    const hostLl = await linkLocal(listener);

    const boot: WorkspaceBoot = { workspaceId: `ws_v6${id}xxxx`, project: '/a', repo: '', branch: 'main', hostAddress: hostLl, hostPort: PORT, stackProtocol: STACK_PROTOCOL, egressAllow: [], harness: 'command' };
    writeFileSync(join(dir, 'host.pub'), `${generateSigningKeyPair().publicKey}\n`);
    writeFileSync(join(dir, 'machine-token'), `${newMachineToken().token}\n`);
    writeFileSync(join(dir, 'workspace.json'), JSON.stringify(boot));
    docker(
      'create', '--name', ws, '--network', network,
      '--cap-add', 'NET_ADMIN', '--cap-add', 'SYS_ADMIN', '--security-opt', 'apparmor=unconfined',
      '-e', `FLY_MACHINE_ID=mv6${id}`,
      '-e', 'SIDEBOARD_WS_TEST_FAKE_FLY_API=1',
      '-e', 'SIDEBOARD_WS_FIRST_LEASE_MS=600000',
      IMAGE,
    );
    docker('cp', `${dir}/.`, `${ws}:/run/sideboard/boot/`);
    docker('start', ws);
    const wsLl = await linkLocal(ws);
    const start = Date.now();
    while ((await as(ws, 'root', 'nft list table inet sideboard >/dev/null && echo up')).out !== 'up') {
      if (Date.now() - start > 60_000) throw new Error('the workspace firewall was never installed');
      await sleep(500);
    }
    // Neighbor entries go stale after about a second and are probed after one more, so each later connect needs a unicast NS and an NA.
    docker('run', '--rm', '--privileged', '--network', `container:${ws}`, '--entrypoint', 'sh', IMAGE, '-c',
      'for f in base_reachable_time_ms:1000 delay_first_probe_time:1; do echo ${f#*:} > /proc/sys/net/ipv6/neigh/eth0/${f%%:*}; done');

    const host = `${hostLl}%eth0`;
    // First contact: a multicast neighbor solicitation out, an advertisement back.
    const first = await connect(ws, 'sideboard', host, PORT, 5000);
    // Past expiry: stale, then probed by unicast to the link-local neighbor, several times over.
    const later: string[] = [];
    for (let i = 0; i < 3; i++) {
      await sleep(4000);
      later.push(await connect(ws, 'sideboard', host, PORT, 5000));
    }
    results.ndToHost = { first, later };
    expect(first).toBe('OPEN');
    expect(later).toEqual(['OPEN', 'OPEN', 'OPEN']);
    expect(await connect(ws, 'egress', host, PORT, 5000)).toBe('OPEN');

    // ND goes out only to the link. Root's raw socket solicits the stand-in's link-local address (answered: the
    // control) and its global address, which the rule refuses (`fe80::/10` and `ff02::/16` only).
    writeFileSync(join(dir, 'ns.py'), NS_PROBE);
    docker('cp', join(dir, 'ns.py'), `${ws}:/tmp/ns.py`);
    const solicit = async (dst: string, target: string) => JSON.parse((await as(ws, 'root', `python3 /tmp/ns.py ${dst} ${target} eth0 3`)).out || '{}') as { sent?: string; na?: boolean };
    const toLinkLocal = await solicit(hostLl, hostLl);
    const toGlobal = await solicit(hostGlobal, hostGlobal);
    results.rawSolicitation = { toLinkLocal, toGlobal };
    expect(toLinkLocal).toEqual({ sent: 'sent', na: true });
    expect(toGlobal.na).toBe(false);
    expect(toGlobal.sent).not.toBe('sent');

    // Nothing broader. The agent still cannot reach the host directly.
    expect(await connect(ws, 'agent', host, PORT, 3000)).not.toBe('OPEN');
    // Root sends no echo request.
    expect((await as(ws, 'root', `ping -6 -c 1 -W 2 ${host}`)).code).not.toBe(0);
    // Inbound: the neighbor's solicitation is answered (so its connect times out rather than failing ND with EHOSTUNREACH), but the SYN and the echo are dropped.
    const inbound = await connect(listener, 'root', `${wsLl}%eth0`, 22, 6000);
    results.inbound = { tcp22: inbound };
    expect(inbound).toBe('TIMEOUT');
    expect((await as(listener, 'root', `ping -6 -c 1 -W 2 ${wsLl}%eth0`)).code).not.toBe(0);
    // The ruleset carries only the ND types.
    const rules = (await as(ws, 'root', 'nft list table inet sideboard')).out;
    const icmp = rules.split('\n').filter((l) => /icmpv6/.test(l)).map((l) => l.trim());
    results.icmpv6Rules = icmp;
    expect(icmp.join('\n')).not.toMatch(/echo|redirect|nd-redirect|parameter-problem|destination-unreachable/);
  }, 300_000);
});
