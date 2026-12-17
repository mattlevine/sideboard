import net from 'node:net';
import tls from 'node:tls';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { generateSigningKeyPair } from '../keys.js';
import { connectPinned, identityCertificate, PinMismatchError } from '../identity-tls.js';
import { LABELS } from '../fly/fly-workspaces.js';
import { MachineRegistry, type WorkspaceRow } from '../host/machine-registry.js';
import { WorkspaceRouter, type MachineRecord } from '../host/router.js';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { bootCredentials, rekeyHandler } from '../testing/sprites-guest.js';
import { postAudit, type HostTarget } from '../workspace/host-link.js';
import { WORKSPACE_PATHS } from '../workspace/wire.js';
import { hostSpriteName, HOST_LINK_SERVICE, stackLabel, workspaceSpriteName } from './naming.js';
import { ensureLinkGrant, linkService } from './host-sprite.js';
import { LINK_HANDSHAKE_TIMEOUT_MS } from './serve-sprites.js';
import { pinHooks } from './pin-hooks.js';
import { ensureTemplate, mintStackTokens } from './provision.js';
import { SpritesHttp } from './sprites-http.js';
import { SpritesMetaStore } from './sprites-meta.js';
import { SpritesWorkspaceApi } from './sprites-workspaces.js';

/**
 * The Sprites transport and the per-boot binding (docs/system/self-hosted-cloud.md
 * §21.3, §21.24): the host's `link` service (the router's own TLS, reached
 * through the stack's one grant), and machine tokens bound to the boot key
 * pinned over the exec API. In-process, with the fake platform behind the real
 * HTTP client.
 */

const STACK = 'sbsp';
type Audit = { event: string; data: Record<string, unknown> };
let cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function stack(opts: { rekeyOutput?: Parameters<typeof rekeyHandler>[0]; handshakeTimeoutMs?: number } = {}) {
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
  const { port } = await router.listen({ port: 0, host: '127.0.0.1', handshakeTimeoutMs: opts.handshakeTimeoutMs ?? LINK_HANDSHAKE_TIMEOUT_MS });
  cleanup.push(() => router.close());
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
  // The link as a workspace dials it: the address its grant name resolved to, 8791 (here the router's test port).
  const target = (secretKey?: string): HostTarget => ({ host: '127.0.0.1', port, pin: identity.publicKey, ...(secretKey ? { clientSecretKey: secretKey } : {}) });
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
  return { server, router, port, compute, machines, audit, target, workspace, identity, admin };
}

const ok = (status: number) => status >= 200 && status < 300;

describe('Sprites transport and binding (§21.3, §21.24)', () => {
  it('over the link a machine token counts only on its own boot key: B’s valid token over A’s channel gets 401 (SP check S2-2, in-process half)', async () => {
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

  it('a peer that never finishes TLS is dropped after the handshake timeout: an open link keeps a workspace awake (§21.24)', async () => {
    const s = await stack({ handshakeTimeoutMs: 300 });
    const started = Date.now();
    const closedAfter = await new Promise<number>((resolve) => {
      const sock = net.connect(s.port, '127.0.0.1');
      sock.on('error', () => {});
      sock.on('close', () => resolve(Date.now() - started));
    });
    expect(closedAfter).toBeLessThan(3000);
    expect(LINK_HANDSHAKE_TIMEOUT_MS).toBe(10_000); // production: Node's default of 120 s held a raw connection open for minutes (measured)
  });

  it('only a Sprite carrying the stack’s label reaches the host’s link, and deleting the grant ends an open link (§21.24) (SP check H-4, fake sprites)', async () => {
    const s = await stack();
    const host = hostSpriteName(STACK);
    await s.admin.createSprite({ name: host, config: { autoIdle: false } });
    await s.admin.putService(host, HOST_LINK_SERVICE, linkService('1', 'img'));
    const a = await s.workspace('/repo/a', 'op-a', 'ws_aaaaaaaaaaaa');
    expect(s.server.fake.get(a.name).labels).toContain(stackLabel(STACK)); // inherited from the template
    await s.admin.createSprite({ name: 'sbsp-other', labels: ['other'] });
    expect(s.server.fake.plane.openLink(a.name, host, HOST_LINK_SERVICE)).toBeNull(); // no grant yet
    expect(await ensureLinkGrant(s.admin, STACK)).toBe('created');
    expect(await ensureLinkGrant(s.admin, STACK)).toBe('kept');
    const link = s.server.fake.plane.openLink(a.name, host, HOST_LINK_SERVICE);
    expect(link?.open).toBe(true);
    expect(s.server.fake.plane.openLink('sbsp-other', host, HOST_LINK_SERVICE)).toBeNull();
    expect(s.server.fake.plane.openLink(a.name, host, 'http')).toBeNull(); // the grant names `link` only
    const g = (await s.admin.listGrants())[0]!;
    await s.admin.deleteGrant(g.service, g.id);
    expect(link?.open).toBe(false);
    expect(s.server.fake.plane.openLink(a.name, host, HOST_LINK_SERVICE)).toBeNull();
  });

  it('an impostor at the link’s address gets the ClientHello and nothing after it (SP check S2-19, in-process half)', async () => {
    const impostor = generateSigningKeyPair();
    const { cert, key } = identityCertificate(impostor.secretKey);
    let appBytes = 0;
    let reached = 0;
    const fake = tls.createServer({ cert, key, minVersion: 'TLSv1.3' }, (sock) => {
      sock.on('data', (d: Buffer) => (appBytes += d.length));
    });
    fake.on('connection', () => reached++);
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', () => r()));
    cleanup.push(() => new Promise((r) => fake.close(() => r())));
    const real = generateSigningKeyPair();
    const boot = generateSigningKeyPair();
    const target = { host: '127.0.0.1', port: (fake.address() as AddressInfo).port, pin: real.publicKey, clientSecretKey: boot.secretKey };
    await expect(connectPinned(target)).rejects.toBeInstanceOf(PinMismatchError);
    await expect(postAudit(target, 'sbm_SBX_CANARY_token', [{ event: 'x', data: {} }])).rejects.toBeInstanceOf(PinMismatchError);
    await new Promise((r) => setTimeout(r, 50));
    expect(reached).toBe(2); // the control: both attempts reached the impostor's TLS
    expect(appBytes).toBe(0);
  });
});
