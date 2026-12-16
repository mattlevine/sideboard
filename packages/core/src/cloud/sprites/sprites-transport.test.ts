import http from 'node:http';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { generateSigningKeyPair } from '../keys.js';
import { connectPinned, identityCertificate, PinMismatchError } from '../identity-tls.js';
import { LABELS } from '../fly/fly-workspaces.js';
import { MachineRegistry, type WorkspaceRow } from '../host/machine-registry.js';
import { PublicRoute, PUBLIC_ROUTE_PATH } from '../host/public-route.js';
import { WorkspaceRouter, type MachineRecord } from '../host/router.js';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { bootCredentials, rekeyHandler } from '../testing/sprites-guest.js';
import { postAudit, type HostTarget } from '../workspace/host-link.js';
import { WORKSPACE_PATHS } from '../workspace/wire.js';
import { workspaceSpriteName } from './naming.js';
import { pinHooks } from './pin-hooks.js';
import { ensureTemplate, mintStackTokens } from './provision.js';
import { SpritesHttp } from './sprites-http.js';
import { SpritesMetaStore } from './sprites-meta.js';
import { SpritesWorkspaceApi } from './sprites-workspaces.js';

/**
 * The Sprites transport and the per-boot binding (docs/system/self-hosted-cloud.md
 * §21.3, §21.4): the host's public route, the router's own TLS inside it, and
 * machine tokens bound to the boot key pinned over the exec API. In-process,
 * with the fake platform behind the real HTTP client.
 */

const STACK = 'sbsp';
type Audit = { event: string; data: Record<string, unknown> };
let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function stack(opts: { rekeyOutput?: Parameters<typeof rekeyHandler>[0] } = {}) {
  const server: FakeSpritesServer = await startFakeSprites();
  cleanup.push(() => server.close());
  server.fake.onExec(rekeyHandler(opts.rekeyOutput));
  const admin = new SpritesHttp(server.fake.orgToken(), server.url);
  const template = await ensureTemplate(admin, { stack: STACK, release: '1', policy: [{ action: 'deny', domain: '*' }] });
  const tokens = await mintStackTokens(admin, { stack: STACK, release: '1', maxSprites: 5 });
  const identity = generateSigningKeyPair();
  const audit: Audit[] = [];
  const machines = new MachineRegistry(null);
  const router = new WorkspaceRouter({
    identity,
    now: Date.now,
    audit: (event, data) => audit.push({ event, data }),
    admission: () => ({ allow: true }),
    // As router-host.ts maps rows.
    machineByTokenHash: (h) => {
      const row = machines.byTokenHash(h);
      if (!row || !row.machineId) return null;
      const rec: MachineRecord = { machineId: row.machineId, workspaceId: row.workspaceId, project: row.project, address: row.address ?? null };
      if (row.bootKey !== undefined) rec.bootKey = row.bootKey;
      return rec;
    },
    releaseLaunchEnv: async () => ({ refused: 'not in this test' }),
    mcpHandle: (_req, res) => void res.writeHead(404).end(),
  });
  await router.listen({ port: 0, host: '127.0.0.1' });
  cleanup.push(() => router.close());
  const route = new PublicRoute({ accept: (s) => router.acceptStream(s), audit: (event, data) => audit.push({ event, data }), perSourcePerMinute: 50 });
  const { port } = await route.listen({ port: 0, host: '127.0.0.1' });
  cleanup.push(() => route.close());
  const compute = new SpritesWorkspaceApi({
    stack: STACK,
    release: '1',
    templateCheckpoint: template.checkpoint,
    host: new SpritesHttp(tokens.host.token, server.url),
    fork: new SpritesHttp(tokens.fork.token, server.url),
    meta: new SpritesMetaStore(null),
    hooks: pinHooks({ machines, router, audit: (event, data) => audit.push({ event, data }) }),
    pollMs: 1,
  });
  const url = `ws://127.0.0.1:${port}${PUBLIC_ROUTE_PATH}`;
  const target = (secretKey?: string): HostTarget => ({ host: '', port: 0, pin: identity.publicKey, outerUrl: url, clientSecretKey: secretKey });
  async function workspace(project: string, opId: string, workspaceId: string) {
    const name = workspaceSpriteName(STACK, project, opId);
    const row: WorkspaceRow = { machineId: name, workspaceId, project, address: null, tokenHash: 'none', repo: '', branch: '', title: 't', volumeId: null, createdAt: 0, createOpId: opId, state: 'creating', taintMarker: null, lastActivity: null, bootKey: null };
    machines.upsert(row);
    await compute.createWorkspaceMachine('', {
      name,
      region: 'iad',
      image: '',
      guest: { cpuKind: 'shared', cpus: 1, memoryMb: 1024 },
      volumeId: '',
      files: [{ guestPath: WORKSPACE_PATHS.hostKey, rawValue: identity.publicKey }],
      metadata: { [LABELS.workspace]: workspaceId, [LABELS.project]: project, [LABELS.op]: opId },
      env: {},
    });
    return { name, creds: () => bootCredentials(server.fake.get(name)) };
  }
  return { server, router, route, compute, machines, audit, url, target, workspace, identity };
}

const ok = (status: number) => status >= 200 && status < 300;

describe('Sprites transport and binding (§21.3, §21.4)', () => {
  it('dials the route by name at the address root resolved, under Node’s default family autoselection (phase 3: “Invalid IP address: undefined”)', async () => {
    const s = await stack();
    const a = await s.workspace('/repo/a', 'op-a', 'ws_aaaaaaaaaaaa');
    const ca = a.creds();
    const named = { ...s.target(ca.secretKey), outerUrl: s.url.replace('127.0.0.1', 'sbsp-route.invalid'), outerAddress: '127.0.0.1' };
    expect(ok(await postAudit(named, ca.token, [{ event: 'hello', data: {} }]))).toBe(true);
  });

  it('over the public route a machine token counts only on its own boot key: B’s valid token over A’s channel gets 401 (SP check S2-2, in-process half)', async () => {
    const s = await stack();
    const a = await s.workspace('/repo/a', 'op-a', 'ws_aaaaaaaaaaaa');
    const b = await s.workspace('/repo/b', 'op-b', 'ws_bbbbbbbbbbbb');
    const ca = a.creds();
    const cb = b.creds();
    expect(ok(await postAudit(s.target(ca.secretKey), ca.token, [{ event: 'hello', data: {} }]))).toBe(true);
    expect(await postAudit(s.target(ca.secretKey), cb.token, [{ event: 'x', data: {} }])).toBe(401);
    expect(await postAudit(s.target(undefined), ca.token, [{ event: 'x', data: {} }])).toBe(401);
    expect(await postAudit(s.target(generateSigningKeyPair().secretKey), ca.token, [{ event: 'x', data: {} }])).toBe(401);
    expect(ok(await postAudit(s.target(cb.secretKey), cb.token, [{ event: 'hello', data: {} }]))).toBe(true);
    const refusals = s.audit.filter((e) => e.event === 'router-refused' && String(e.data.reason).includes('channel key'));
    expect(refusals).toHaveLength(3);
  });

  it('a stop forgets the boot’s pin, and a start re-keys: earlier credentials get 401 (SP check X-2, fake sprites)', async () => {
    const s = await stack();
    const a = await s.workspace('/repo/a', 'op-a', 'ws_aaaaaaaaaaaa');
    const before = a.creds();
    await s.compute.stopMachine('', a.name);
    expect(s.machines.byWorkspace('ws_aaaaaaaaaaaa')?.bootKey).toBeNull();
    expect(await postAudit(s.target(before.secretKey), before.token, [{ event: 'x', data: {} }])).toBe(401);
    await s.compute.startMachine('', a.name);
    const after = a.creds();
    expect(after.token).not.toBe(before.token);
    expect(await postAudit(s.target(before.secretKey), before.token, [{ event: 'x', data: {} }])).toBe(401);
    expect(ok(await postAudit(s.target(after.secretKey), after.token, [{ event: 'hello', data: {} }]))).toBe(true);
  });

  it('a rekey that answers for another Sprite pins nothing; the start fails closed and the Sprite is stopped (SP check X-2, fake sprites)', async () => {
    const s = await stack({ rekeyOutput: { output: () => JSON.stringify({ v: 1, sprite: 'sbsp-ws-w-other', boot: 'aaaaaaaaaa', bootKey: generateSigningKeyPair().publicKey, tokenHash: 'A'.repeat(43) }) } });
    await expect(s.workspace('/repo/a', 'op-a', 'ws_aaaaaaaaaaaa')).rejects.toThrow(/did not rekey: rekey: answered for another Sprite/);
    const name = workspaceSpriteName(STACK, '/repo/a', 'op-a');
    expect(s.server.fake.get(name).status).toBe('cold');
    expect(s.machines.byWorkspace('ws_aaaaaaaaaaaa')?.bootKey).toBeNull();
  });

  it('the public route serves only the upgrade, and rate-limits before it (SP check S2-2, in-process half)', async () => {
    const s = await stack();
    const port = Number(new URL(s.url).port);
    const plain = await fetch(`http://127.0.0.1:${port}/`);
    expect(plain.status).toBe(404);
    const post = await fetch(`http://127.0.0.1:${port}${PUBLIC_ROUTE_PATH}`, { method: 'POST', body: 'x' });
    expect(post.status).toBe(404);
    const upgrade = (path: string) =>
      new Promise<number>((resolve) => {
        const req = http.request({ host: '127.0.0.1', port, path, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
        req.on('upgrade', (res, sock) => (sock.destroy(), resolve(res.statusCode ?? 0)));
        req.on('response', (res) => resolve(res.statusCode ?? 0));
        req.end();
      });
    expect(await upgrade('/v1/control')).toBe(404);
    expect(await upgrade('/mcp/x')).toBe(404);
    const limited = new PublicRoute({ accept: () => false, audit: (event, data) => s.audit.push({ event, data }), perSourcePerMinute: 2 });
    const lp = (await limited.listen({ port: 0, host: '127.0.0.1' })).port;
    cleanup.push(() => limited.close());
    const codes: number[] = [];
    for (let i = 0; i < 3; i++) {
      codes.push(
        await new Promise<number>((resolve) => {
          const req = http.request({ host: '127.0.0.1', port: lp, path: PUBLIC_ROUTE_PATH, headers: { connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } });
          req.on('upgrade', (res, sock) => (sock.destroy(), resolve(res.statusCode ?? 0)));
          req.on('response', (res) => resolve(res.statusCode ?? 0));
          req.end();
        }),
      );
    }
    expect(codes).toEqual([101, 101, 429]);
    expect(s.audit.some((e) => e.event === 'public-route-refused' && e.data.status === 429)).toBe(true);
  });

  it('the outer upgrade carries no credential: no machine token, key or bearer in what the edge and egress proxy see (SP check S2-2, in-process half)', async () => {
    const seen: http.IncomingHttpHeaders[] = [];
    const spy = http.createServer();
    spy.on('upgrade', (req, socket) => (seen.push(req.headers), socket.end('HTTP/1.1 404 Not Found\r\n\r\n')));
    await new Promise<void>((r) => spy.listen(0, '127.0.0.1', () => r()));
    cleanup.push(() => new Promise((r) => spy.close(() => r())));
    const key = generateSigningKeyPair();
    const url = `ws://127.0.0.1:${(spy.address() as AddressInfo).port}${PUBLIC_ROUTE_PATH}`;
    await expect(postAudit({ host: '', port: 0, pin: key.publicKey, outerUrl: url, clientSecretKey: key.secretKey }, 'sbm_SBX_CANARY_token', [])).rejects.toThrow(/refused the upgrade/);
    const all = JSON.stringify(seen);
    expect(seen).toHaveLength(1);
    expect(all).not.toContain('SBX_CANARY');
    expect(all).not.toContain(key.publicKey);
    expect(seen[0].authorization).toBeUndefined();
    expect(seen[0]['x-sideboard-machine']).toBeUndefined();
  });

  it('an impostor behind the route gets the ClientHello and nothing after it (SP check S2-19, in-process half)', async () => {
    const impostor = generateSigningKeyPair();
    const { cert, key } = identityCertificate(impostor.secretKey);
    let appBytes = 0;
    let reached = 0;
    const fake = tls.createServer({ cert, key, minVersion: 'TLSv1.3' }, (sock) => {
      sock.on('data', (d: Buffer) => (appBytes += d.length));
    });
    const audit: Audit[] = [];
    const route = new PublicRoute({ accept: (stream) => (reached++, fake.emit('connection', stream), true), audit: (event, data) => audit.push({ event, data }) });
    const { port } = await route.listen({ port: 0, host: '127.0.0.1' });
    cleanup.push(() => route.close());
    const real = generateSigningKeyPair();
    const boot = generateSigningKeyPair();
    const target = { host: '', port: 0, pin: real.publicKey, outerUrl: `ws://127.0.0.1:${port}${PUBLIC_ROUTE_PATH}`, clientSecretKey: boot.secretKey };
    await expect(connectPinned(target)).rejects.toBeInstanceOf(PinMismatchError);
    await expect(postAudit(target, 'sbm_SBX_CANARY_token', [{ event: 'x', data: {} }])).rejects.toBeInstanceOf(PinMismatchError);
    await new Promise((r) => setTimeout(r, 50));
    expect(reached).toBe(2); // the control: both attempts reached the impostor's TLS
    expect(appBytes).toBe(0);
  });
});
