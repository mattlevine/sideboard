import { createServer } from 'node:net';
import tls from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { generateSigningKeyPair } from './keys.js';
import { identityCertificate } from './identity-tls.js';
import { WorkspaceRouter, type MachineRecord, type RouterHost } from './host/router.js';
import { newMachineToken, signLease, verifyLease } from './host/launch-bearers.js';
import { fetchLaunchEnv, openControl, pinnedRequest, postAudit, proxiedHeaders, type HostTarget } from './workspace/host-link.js';
import { STACK_PROTOCOL, FIXED_SURFACE, ROUTES } from './workspace/wire.js';
import { EgressAudit } from './workspace/egress-audit.js';
import { testBroker } from './testing/test-broker.js';
import type { Admission } from './host/host-admission.js';

/**
 * The 8791 router (docs/system/self-hosted-cloud.md §2.4, T9; §16 S2 checks
 * 2, 11, 12 and 19). In-process: the router on loopback with a real TLS
 * listener and the identity key, two machines (A and B) with their own tokens.
 * The Docker run (workspace-e2e) repeats the network halves across containers.
 */

type Audit = { event: string; data: Record<string, unknown> };

function harness(opts: { admission?: Admission; now?: () => number } = {}) {
  const identity = generateSigningKeyPair();
  const audit: Audit[] = [];
  const a = newMachineToken();
  const b = newMachineToken();
  const machines = new Map<string, MachineRecord>([
    [a.tokenHash, { machineId: 'm-a', workspaceId: 'ws_aaaaaaaaaa', project: '/repo-a' }],
    [b.tokenHash, { machineId: 'm-b', workspaceId: 'ws_bbbbbbbbbb', project: '/repo-b' }],
  ]);
  const host: RouterHost = {
    identity,
    now: opts.now ?? Date.now,
    audit: (event, data) => audit.push({ event, data }),
    admission: () => opts.admission ?? { allow: true },
    machineByTokenHash: (h) => machines.get(h) ?? null,
    releaseLaunchEnv: async (m, _req, launch) => {
      const l = await broker.beginLaunch({ workspace: m.workspaceId, launch, project: m.project });
      return { env: { [`KEY_${m.project.slice(-1).toUpperCase()}`]: `canary-${m.project}` }, released: [`KEY_${m.project.slice(-1).toUpperCase()}`], mcpServers: l.servers };
    },
    mcpHandle: (req, res, ctx) => broker.handle(req, res, { workspace: ctx.workspace }),
  };
  const broker = testBroker((event, data) => audit.push({ event, data }));
  const router = new WorkspaceRouter(host);
  return { identity, audit, a, b, machines, host, router, broker };
}

let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0)) await c();
});

async function up(opts: { admission?: Admission; now?: () => number } = {}) {
  const h = harness(opts);
  const { port } = await h.router.listen({ port: 0, host: '127.0.0.1' });
  cleanup.push(() => h.router.close());
  const target: HostTarget = { host: '127.0.0.1', port, pin: h.identity.publicKey };
  return { ...h, port, target };
}

describe('8791 router', () => {
  it('times out when the pinned router accepts a request but never replies', async () => {
    const identity = generateSigningKeyPair();
    const server = tls.createServer(identityCertificate(identity.secretKey), (socket) => socket.resume());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    cleanup.push(async () => void server.close());
    const port = (server.address() as { port: number }).port;
    const target = { host: '127.0.0.1', port, pin: identity.publicKey };
    await expect(pinnedRequest(target, { method: 'POST', path: ROUTES.audit, timeoutMs: 100 })).rejects.toThrow('router request timed out');
  });

  it('serves only §2.4’s fixed surface; git, file and blob routes find nothing and are audited (S2 check 12)', async () => {
    const h = await up();
    expect(h.router.routeTable().map((r) => `${r.method} ${r.path}`)).toEqual(FIXED_SURFACE.map((r) => `${r.method} ${r.path}`));
    const token = { authorization: `Machine ${h.a.token}` };
    for (const [method, path] of [
      ['GET', '/'],
      ['GET', '/v1/git/refs/heads/main'],
      ['POST', '/v1/git/receive-pack'],
      ['PUT', '/v1/files/work/checkout/x'],
      ['GET', '/v1/files/work/checkout/x'],
      ['POST', '/v1/blob'],
      ['GET', '/v1/workspaces/ws_bbbbbbbbbb/transcript'],
      ['POST', '/v2/control'],
      ['GET', '/v1/launch-env/../vault'],
    ] as const) {
      const res = await pinnedRequest(h.target, { method, path, headers: token, body: method === 'GET' ? undefined : 'x' });
      expect([404, 405]).toContain(res.status);
    }
    // Known routes with the wrong method.
    expect((await pinnedRequest(h.target, { method: 'GET', path: ROUTES.launchEnv, headers: token })).status).toBe(405);
    expect((await pinnedRequest(h.target, { method: 'GET', path: ROUTES.audit, headers: token })).status).toBe(405);
    const refused = h.audit.filter((e) => e.event === 'router-refused');
    expect(refused.filter((e) => e.data.reason === 'no such route').length).toBeGreaterThanOrEqual(8);
    // The audit route stores audit events only, tagged by the connection.
    expect(await postAudit(h.target, h.a.token, [{ event: 'egress-refused', data: { host: 'example.org', workspace: 'ws_bbbbbbbbbb', machine: 'm-b' } }])).toBe(200);
    const tagged = h.audit.find((e) => e.event === 'ws-egress-refused')!;
    expect(tagged.data).toMatchObject({ host: 'example.org', machine: 'm-a', workspace: 'ws_aaaaaaaaaa' });
  });

  it('rate limits one machine’s audit flood, and every record is delivered or counted exactly', async () => {
    let now = Date.now();
    const h = await up({ now: () => now });
    const proxy = new EgressAudit((batch) => postAudit(h.target, h.a.token, batch));
    // JSON escapes these names to six bytes a character, so the flood also overfills the proxy's queue.
    const flood = (from: number, to: number) => {
      for (let i = from; i < to; i++) proxy.dns({ name: `${i}`.padEnd(200, '\0'), type: 1, answer: 'nxdomain' });
    };
    const written = () => h.audit.filter((e) => e.event === 'ws-dns-refused' && e.data.machine === 'm-a');
    flood(0, 10_000);
    await proxy.flush();
    expect(written().length).toBeGreaterThan(1900);
    expect(written().length).toBeLessThanOrEqual(2000);
    const atLimit = written().length;
    await proxy.flush();
    expect(written()).toHaveLength(atLimit);
    // The budget is the machine's own, and a refused batch writes nothing.
    expect(await postAudit(h.target, h.b.token, [{ event: 'dns-refused', data: { name: 'other.invalid' } }])).toBe(200);
    expect(h.audit.filter((e) => e.event === 'router-refused')).toEqual([]);
    flood(10_000, 11_000);
    // Two seconds, the proxy's timer, buys 120 records: two batches, three with what was left over.
    now += 2000;
    await proxy.flush();
    expect(written().length - atLimit).toBeLessThanOrEqual(150);
    expect(written().length).toBeGreaterThan(atLimit);
    for (let tick = 0; tick < 100; tick++) {
      now += 2000;
      await proxy.flush();
    }
    const lost = h.audit.filter((e) => e.event === 'ws-egress-audit-overflow').reduce((n, e) => n + (e.data.dropped as number), 0);
    expect(lost).toBeGreaterThan(5000);
    expect(new Set(written().map((e) => e.data.name)).size).toBe(written().length);
    expect(written().length + lost).toBe(11_000);
  }, 30_000);

  it('binds launch env and the control channel to the connection’s machine (S2 check 11)', async () => {
    const h = await up();
    const env = await fetchLaunchEnv(h.target, h.a.token, { workspaceId: 'ws_aaaaaaaaaa', chatId: 'c1', harness: 'claude' });
    expect(env.env).toEqual({ KEY_A: 'canary-/repo-a' });
    expect(env.bearer).toMatch(/^sbl_/);
    // A asks for B's launch env: refused and audited, and nothing of B's comes back.
    const err = await fetchLaunchEnv(h.target, h.a.token, { workspaceId: 'ws_bbbbbbbbbb', chatId: 'c1', harness: 'claude' }).catch((e: Error & { status?: number }) => e);
    expect((err as { status?: number }).status).toBe(403);
    expect(JSON.stringify(err)).not.toContain('repo-b');
    expect(h.audit.some((e) => e.event === 'router-refused' && e.data.reason === 'not this machine’s workspace' && e.data.asked === 'ws_bbbbbbbbbb')).toBe(true);
    // Control channels are bound to the token's machine, whatever the hello says.
    const seen: string[] = [];
    h.host.onControl = (conn) => seen.push(conn.machine.machineId);
    const ctl = await openControl(h.target, h.a.token);
    ctl.send({ type: 'hello', workspaceId: 'ws_bbbbbbbbbb', stackProtocol: STACK_PROTOCOL, release: 't', generations: [], taintMarker: 'present' });
    await new Promise((r) => setTimeout(r, 50));
    expect(seen).toEqual(['m-a']);
    expect(h.router.control('m-a')?.machine.workspaceId).toBe('ws_aaaaaaaaaa');
    expect(h.router.control('m-b')).toBeNull();
    ctl.close();
  });

  it('refuses a missing or wrong machine token on the control channel and launch env, audited (S2 check 2, in-process half)', async () => {
    const h = await up();
    const bogus = newMachineToken().token;
    await expect(openControl(h.target, bogus)).rejects.toMatchObject({ status: 401 });
    await expect(fetchLaunchEnv(h.target, bogus, { workspaceId: 'ws_aaaaaaaaaa', chatId: 'c', harness: 'claude' })).rejects.toMatchObject({ status: 401 });
    expect((await pinnedRequest(h.target, { method: 'POST', path: ROUTES.launchEnv, body: '{}' })).status).toBe(401);
    expect(h.audit.filter((e) => e.event === 'router-refused' && e.data.status === 401).length).toBe(3);
  });

  it('MCP goes to the broker with the connection’s workspace and its bearer unchanged; none, or workspace B’s, is 401 and audited (S2 check 2, in-process half)', async () => {
    const h = await up();
    const envA = await fetchLaunchEnv(h.target, h.a.token, { workspaceId: 'ws_aaaaaaaaaa', chatId: 'c', harness: 'claude' });
    const envB = await fetchLaunchEnv(h.target, h.b.token, { workspaceId: 'ws_bbbbbbbbbb', chatId: 'c', harness: 'claude' });
    const bearerOf = (env: typeof envA) => env.mcpServers[0]!.headers!.Authorization!;
    expect(bearerOf(envA)).toMatch(/^Bearer /);
    // The router's own bearer is not the MCP one, and launches are begun with the router's launch id.
    expect(bearerOf(envA)).not.toContain(envA.bearer);
    expect(h.broker.launches.map((l) => [l.workspace, l.launch, l.project])).toEqual([
      ['ws_aaaaaaaaaa', envA.launchId, '/repo-a'],
      ['ws_bbbbbbbbbb', envB.launchId, '/repo-b'],
    ]);
    const mcp = (auth: string | null, machine = h.a.token) =>
      pinnedRequest(h.target, { method: 'POST', path: '/mcp/linear/', headers: { ...proxiedHeaders(machine), ...(auth ? { authorization: auth } : {}) }, body: '{}' });
    expect((await mcp(null)).status).toBe(401);
    expect((await mcp(bearerOf(envB))).status).toBe(401);
    // Another machine's token never reaches the broker.
    const before = h.broker.seen.length;
    expect((await mcp(bearerOf(envA), newMachineToken().token)).status).toBe(401);
    expect(h.broker.seen.length).toBe(before);
    expect((await mcp(bearerOf(envA))).status).toBe(200);
    // Workspace from the connection; Authorization unchanged; the machine header gone.
    expect(h.broker.seen.at(-1)).toMatchObject({ workspace: 'ws_aaaaaaaaaa', authorization: bearerOf(envA), machineHeader: null, method: 'POST' });
    expect(h.audit.filter((e) => e.event === 'router-refused' && e.data.route === 'mcp').length).toBe(3);
  });

  it('answers 503 on launch env while the host is held, and never releases', async () => {
    const h = await up({ admission: { allow: false, reason: 'held: waiting for one of your devices', retryAfter: 30 } });
    const res = await pinnedRequest(h.target, { method: 'POST', path: ROUTES.launchEnv, headers: { authorization: `Machine ${h.a.token}` }, body: JSON.stringify({ workspaceId: 'ws_aaaaaaaaaa', chatId: 'c', harness: 'claude' }) });
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('30');
    expect(h.audit.some((e) => e.event === 'launch-env-released')).toBe(false);
  });

  it('a listener with another key receives nothing after the ClientHello (S2 check 19, host half)', async () => {
    const h = harness();
    const impostor = generateSigningKeyPair();
    const { cert, key } = identityCertificate(impostor.secretKey);
    const received: Buffer[] = [];
    // A raw TCP listener records every byte, then hands the bytes to a TLS server with the wrong key.
    const tlsServer = tls.createServer({ cert, key, minVersion: 'TLSv1.3' }, (s) => s.on('data', (d: Buffer) => received.push(d)));
    const tcp = createServer((sock) => {
      sock.on('data', (d: Buffer) => received.push(Buffer.from(`RAW:${d.length}:`)));
      tlsServer.emit('connection', sock);
    });
    await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', () => r()));
    cleanup.push(async () => void tcp.close());
    const port = (tcp.address() as { port: number }).port;
    let mismatch: string | null | undefined;
    const target: HostTarget = { host: '127.0.0.1', port, pin: h.identity.publicKey, onMismatch: (k) => (mismatch = k) };
    await expect(fetchLaunchEnv(target, h.a.token, { workspaceId: 'ws_aaaaaaaaaa', chatId: 'c', harness: 'claude' })).rejects.toThrow('key mismatch');
    await expect(openControl(target, h.a.token)).rejects.toThrow('key mismatch');
    await expect(postAudit(target, h.a.token, [{ event: 'x', data: {} }])).rejects.toThrow('key mismatch');
    await new Promise((r) => setTimeout(r, 100));
    expect(mismatch).toBe(impostor.publicKey);
    // The TLS server decrypted no application byte: no token, no bearer, no audit event.
    expect(received.filter((d) => !d.toString().startsWith('RAW:'))).toEqual([]);
    const raw = received.map((d) => d.toString('latin1')).join('');
    expect(raw).not.toContain(h.a.token);
  });

  it('leases are signed for one machine; the watchdog refuses anything else', () => {
    const identity = generateSigningKeyPair();
    const lease = signLease(identity.secretKey, { machineId: 'm-a', until: 1_000, boot: 'b' });
    expect(verifyLease(lease, identity.publicKey, 'm-a')).not.toBeNull();
    expect(verifyLease(lease, identity.publicKey, 'm-b')).toBeNull();
    expect(verifyLease({ ...lease, until: 9_999_999 }, identity.publicKey, 'm-a')).toBeNull();
    expect(verifyLease(signLease(generateSigningKeyPair().secretKey, { machineId: 'm-a', until: 1_000, boot: 'b' }), identity.publicKey, 'm-a')).toBeNull();
  });
});
