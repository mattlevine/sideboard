import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LABELS } from '../fly/fly-workspaces.js';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { startFakeGateway } from '../testing/fake-sprites-gateway.js';
import { bootCredentials, rekeyHandler } from '../testing/sprites-guest.js';
import { hostGuest } from '../testing/sprites-host-guest.js';
import { hostAccessDescription, hostBundleImage, memoryBirthRecord, orgSession, SpritesHostFly } from './host-fly.js';
import { parseSpritesEnv } from './serve-sprites.js';
import { hostPosture, HOST_ENV_PATH } from './host-sprite.js';
import { startGatewayRoute } from '../workspace/gateway-route.js';
import { defaultStackConfig, formatStackConfig, parseStackConfig, writeStackConfig } from '../stack-config.js';
import { readMacCloudState } from '../mac-state.js';
import { BOOT_KEY_PATH, BOOT_TOKEN_PATH } from './boot-key.js';
import { applyConnectors, CONNECTOR_PLACEHOLDER, connectorLaunchEnv, connectProjectKey, deleteStackConnectors } from './connectors.js';
import { rowCents } from './cost.js';
import { workspacePolicy } from './egress.js';
import { lockSprites, recoverFromCheckpoint, spritesPeers, urlPosture } from './mac-ops.js';
import { forkTokenSpec, projectLabel, projectPrefix, recoveryName, stackLabel } from './naming.js';
import { ensureProjectTemplate, ensureTemplate, mintStackTokens } from './provision.js';
import { SpritesApiError } from './sprites-api.js';
import { SpritesHttp } from './sprites-http.js';
import { SpritesMetaStore } from './sprites-meta.js';
import { SpritesWorkspaceApi } from './sprites-workspaces.js';
import { convergeSpritesWorkspaces } from '../cli/deploy-sprites.js';

/**
 * SP-c, money and safety on Sprites (docs/system/self-hosted-cloud.md §21.3,
 * §21.6, §21.9): Connectors for API keys, Lock's order, the dollar budget and
 * usage, recovery from the Mac, the audits, and `deploy` with a kept stack root.
 */

const STACK = 'sbsp';
const CANARY = 'SBX_CANARY_connector_key_7f3a';
let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function stack() {
  const server: FakeSpritesServer = await startFakeSprites();
  cleanup.push(() => server.close());
  server.fake.onExec(rekeyHandler());
  const admin = new SpritesHttp(server.fake.orgToken(), server.url);
  const template = await ensureTemplate(admin, { stack: STACK, release: '1', policy: [{ action: 'deny', domain: '*' }] });
  // Project /repo/a has connectors: its workspaces fork its labeled template (§21.6); /repo/b's fork the release template.
  const projectA = await ensureProjectTemplate(admin, { stack: STACK, release: '1', template, project: '/repo/a' });
  const tokens = await mintStackTokens(admin, { stack: STACK, release: '1', maxSprites: 10, projectTemplates: [projectA.name] });
  const host = new SpritesHttp(tokens.host.token, server.url);
  const compute = new SpritesWorkspaceApi({ stack: STACK, release: '1', templateCheckpoint: template.checkpoint, projectTemplates: { '/repo/a': projectA }, host, fork: new SpritesHttp(tokens.fork.token, server.url), usage: new SpritesHttp(tokens.usage.token, server.url), meta: new SpritesMetaStore(null), hooks: { onBoot: () => {}, onInvalidate: () => {} }, now: () => server.fake.now(), pollMs: 1 });
  const workspace = async (project: string, op: string) => {
    const m = await compute.createWorkspaceMachine('', { name: '', region: 'iad', image: '', guest: { cpuKind: 'shared', cpus: 1, memoryMb: 1 }, volumeId: '', files: [], metadata: { [LABELS.project]: project, [LABELS.op]: op, [LABELS.workspace]: `ws_${op}xxxxxxxx` }, env: {} });
    return m.id;
  };
  return { server, fake: server.fake, admin, template, projectA, tokens, host, compute, workspace };
}

/** An upstream that records what it was sent, standing in for api.anthropic.com. */
async function echo() {
  const seen: { host: string; path: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ host: String(req.headers.host), path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (req.url?.startsWith('/redirect')) return void res.writeHead(302, { location: 'https://example.com/' }).end();
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  cleanup.push(() => new Promise((r) => server.close(() => r())));
  return { seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

/** The in-VM path: the agent → sbgw's route → this Sprite's gateway → the upstream. */
async function agentPath(s: Awaited<ReturnType<typeof stack>>, sprite: string, ids: string[]) {
  const gw = await startFakeGateway(s.fake, sprite);
  cleanup.push(() => gw.close());
  const route = await startGatewayRoute({ allowed: () => new Set(ids.map((id) => `custom_api/${id}`)), upstream: { host: '127.0.0.1', port: gw.port } }, { host: '127.0.0.1', port: 0 });
  cleanup.push(() => route.close());
  return (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${route.port}${path}`, { redirect: 'manual', ...init });
}

describe('Connectors for API keys (§21.6, S4 on Sprites)', () => {
  it('a connector covers no workspace name, so the host still creates them; a name-prefix policy would have stopped every create (measured in phase 3)', async () => {
    const s = await stack();
    await connectProjectKey(s.admin, { stack: STACK, project: '/repo/a', kind: 'anthropic', credential: CANARY });
    expect(s.fake.get(await s.workspace('/repo/a', 'op1')).labels).toEqual([stackLabel(STACK), projectLabel(STACK, '/repo/a')]);
    expect(s.fake.get(await s.workspace('/repo/b', 'op2')).labels).toEqual([stackLabel(STACK)]);
    // The design phase 3 replaced: a policy by name prefix covers the names, and no restricted token may create there.
    await s.admin.createCustomApiConnection({ name: 'by prefix', baseApiUrl: 'https://api.anthropic.com', credential: CANARY, auth: { method: 'custom_header', header: 'x-api-key' }, accessPolicy: { namePrefix: projectPrefix(STACK, '/repo/c') } });
    await expect(s.workspace('/repo/c', 'op3')).rejects.toThrow(/covered by a grant or access policy/);
    // And the fork token names each template it may fork: the platform takes no glob.
    await expect(s.admin.mintToken({ ...forkTokenSpec(STACK, '1', 1), sprites: { [`${s.template.name}-*`]: ['fork'] } })).rejects.toThrow(/unknown sprite/);
  });

  it('the key reaches the vendor and never the workspace: the launch env holds a placeholder and the gateway address (SP checks S4-1 and S4-7, fake sprites)', async () => {
    const s = await stack();
    const up = await echo();
    const ws = await s.workspace('/repo/a', 'op1');
    const c = await connectProjectKey(s.admin, { stack: STACK, project: '/repo/a', kind: 'anthropic', credential: CANARY, baseApiUrl: up.url });
    expect(c.accessPolicy).toMatchObject({ spriteLabels: [projectLabel(STACK, '/repo/a')], namePrefix: undefined });
    expect(s.fake.get(ws).labels).toEqual([stackLabel(STACK), projectLabel(STACK, '/repo/a')]);
    const launch = applyConnectors({ env: { ANTHROPIC_API_KEY: CANARY, OTHER: 'x' }, released: ['ANTHROPIC_API_KEY', 'OTHER'] }, [{ kind: 'anthropic', id: c.id }]);
    expect(JSON.stringify(launch)).not.toContain(CANARY);
    expect(launch.env).toMatchObject({ ANTHROPIC_API_KEY: CONNECTOR_PLACEHOLDER, ANTHROPIC_BASE_URL: `http://127.10.0.2/v1/gateway/custom_api/${c.id}`, OTHER: 'x' });
    const agent = await agentPath(s, ws, connectorLaunchEnv([{ kind: 'anthropic', id: c.id }]).gateway.map((g) => g.split('/')[1]!));
    const base = `/v1/gateway/custom_api/${c.id}`;
    const res = await agent(`${base}/v1/messages?k=${CONNECTOR_PLACEHOLDER}`, { method: 'POST', headers: { 'x-api-key': CONNECTOR_PLACEHOLDER, authorization: `Bearer ${CONNECTOR_PLACEHOLDER}`, cookie: `k=${CONNECTOR_PLACEHOLDER}` }, body: JSON.stringify({ k: CONNECTOR_PLACEHOLDER }) });
    expect(res.status).toBe(200);
    const got = up.seen.at(-1)!;
    // Injected into its one field; the agent's own values elsewhere pass unchanged; Authorization and Cookie are stripped.
    expect(got.headers['x-api-key']).toBe(CANARY);
    expect(got.headers.authorization).toBeUndefined();
    expect(got.headers.cookie).toBeUndefined();
    expect(got.path).toContain(`k=${CONNECTOR_PLACEHOLDER}`);
    expect(got.body).toContain(CONNECTOR_PLACEHOLDER);
    const sprite = s.fake.get(ws);
    expect([...sprite.disk.values(), ...sprite.tmpfs.values(), ...s.fake.writes.map((w) => w.data)].join('\n')).not.toContain(CANARY);
  });

  it('the credential goes only to the connection’s origin, and only for its project’s Sprites (SP checks S4-2 and S4-8, fake sprites)', async () => {
    const s = await stack();
    const up = await echo();
    const mine = await s.workspace('/repo/a', 'op1');
    const other = await s.workspace('/repo/b', 'op2');
    const c = await connectProjectKey(s.admin, { stack: STACK, project: '/repo/a', kind: 'anthropic', credential: CANARY, baseApiUrl: up.url });
    const agent = await agentPath(s, mine, [c.id]);
    await agent(`/v1/gateway/custom_api/${c.id}/v1/messages`, { headers: { host: 'evil.example' } });
    expect(up.seen.at(-1)!.host).toBe(new URL(up.url).host);
    expect((await agent(`/v1/gateway/custom_api/${c.id}//evil.example/x`)).status).toBe(403);
    const theirs = await agentPath(s, other, [c.id]);
    expect((await theirs(`/v1/gateway/custom_api/${c.id}/v1/messages`)).status).toBe(403);
    expect(up.seen.every((r) => r.host === new URL(up.url).host)).toBe(true);
  });

  it('a redirect from an allowed endpoint comes back unchanged and is not followed (SP check S4-9, fake sprites)', async () => {
    const s = await stack();
    const up = await echo();
    const ws = await s.workspace('/repo/a', 'op1');
    const c = await connectProjectKey(s.admin, { stack: STACK, project: '/repo/a', kind: 'anthropic', credential: CANARY, baseApiUrl: up.url });
    const res = await (await agentPath(s, ws, [c.id]))(`/v1/gateway/custom_api/${c.id}/redirect`);
    expect([res.status, res.headers.get('location')]).toEqual([302, 'https://example.com/']);
    expect(up.seen).toHaveLength(1);
  });

  it('rotation reaches the next request without a restart; with egress "none" the gateway still serves; a deleted connector ends at once (SP checks S4-5, S4-6 and S2-14, fake sprites)', async () => {
    const s = await stack();
    const up = await echo();
    const ws = await s.workspace('/repo/a', 'op1');
    await s.host.setPolicy(ws, [{ action: 'deny', domain: '*' }]); // egress "none"
    const startedAt = s.fake.get(ws).lastStartAt;
    const c = await connectProjectKey(s.admin, { stack: STACK, project: '/repo/a', kind: 'anthropic', credential: CANARY, baseApiUrl: up.url });
    const agent = await agentPath(s, ws, [c.id]);
    await agent(`/v1/gateway/custom_api/${c.id}/a`);
    await s.admin.replaceConnectionCredential(c.id, `${CANARY}_rotated`);
    await agent(`/v1/gateway/custom_api/${c.id}/b`);
    expect(up.seen.map((r) => r.headers['x-api-key'])).toEqual([CANARY, `${CANARY}_rotated`]);
    expect(s.fake.get(ws).lastStartAt).toBe(startedAt);
    await s.admin.deleteConnection(c.id);
    expect((await agent(`/v1/gateway/custom_api/${c.id}/c`)).status).toBe(404);
    expect(up.seen).toHaveLength(2);
  });

  it('Lock and destroy delete this stack’s connectors only: never a stack whose name extends it (third review)', async () => {
    const s = await stack();
    const make = (name: string, labels: string[]) => s.admin.createCustomApiConnection({ name, baseApiUrl: 'https://api.anthropic.com', credential: CANARY, auth: { method: 'custom_header', header: 'x-api-key' }, accessPolicy: { spriteLabels: labels } });
    const mine = [await make('x1', [stackLabel('foo')]), await make('x2', [projectLabel('foo', '/repo/a')])];
    const theirs = [await make('y1', [stackLabel('foo-p')]), await make('y2', [projectLabel('foo-p', '/repo/a')])];
    const r = await deleteStackConnectors(s.admin, 'foo');
    expect(r.deleted.sort()).toEqual(mine.map((c) => c.id).sort());
    expect([...s.fake.connections.keys()].sort()).toEqual(theirs.map((c) => c.id).sort());
  });

  it('with egress "allowlist", an unlisted host is refused by the platform policy whatever the request carries (SP check S4-3, fake sprites)', async () => {
    const s = await stack();
    const ws = await s.workspace('/repo/a', 'op1');
    await s.host.setPolicy(ws, workspacePolicy(['registry.npmjs.org']));
    expect(['registry.npmjs.org', 'sbsp-host.fly.dev', 'evil.example', 'api.anthropic.com'].map((h) => s.fake.allowsHost(ws, h))).toEqual([true, false, false, false]);
    // Open egress, the default: the platform lets any name through; the VM's proxy and firewall hold the address rules.
    await s.host.setPolicy(ws, workspacePolicy(['registry.npmjs.org'], 'full'));
    expect(['registry.npmjs.org', 'evil.example', 'example.org'].map((h) => s.fake.allowsHost(ws, h))).toEqual([true, true, true]);
  });

  it('a restricted token cannot read, create or delete a connector (SP check S2-6, fake sprites)', async () => {
    const s = await stack();
    for (const call of [() => s.host.listConnections(), () => connectProjectKey(s.host, { stack: STACK, project: '/repo/a', kind: 'openai', credential: CANARY })]) {
      await expect(call()).rejects.toMatchObject({ status: 403 });
    }
  });
});


describe('Lock, stored state and recovery on Sprites (§21.3, §21.10)', () => {
  it('Lock deletes a running tainted Sprite’s checkpoints one at a time, then stops it cold; a stopped Sprite is never woken (SP check S2-15, fake sprites)', async () => {
    const s = await stack();
    const running = [await s.workspace('/repo/a', 'op1'), await s.workspace('/repo/a', 'op2'), await s.workspace('/repo/b', 'op3')];
    const cold = await s.workspace('/repo/b', 'op4');
    for (const n of [...running, cold]) for (let i = 0; i < 3; i++) await s.admin.createCheckpoint(n);
    await s.host.stopSprite(cold, { cold: true });
    const t0 = Date.now();
    const coldStartedAt = s.fake.get(cold).lastStartAt;
    // Lock stops everything it lists, the already-stopped Sprite included.
    await Promise.all([...running, cold].map((n) => s.compute.stopMachine('', n)));
    expect(Date.now() - t0).toBeLessThan(30_000);
    for (const n of running) expect([s.fake.get(n).status, s.fake.get(n).checkpoints.length]).toEqual(['cold', 0]);
    expect([s.fake.get(cold).status, s.fake.get(cold).checkpoints.length]).toEqual(['cold', 3]); // untouched: a delete would have started it
    expect(s.fake.get(cold).lastStartAt).toBe(coldStartedAt);
    // The Mac's half: connectors deleted, and the root revoked ends every stack token.
    await connectProjectKey(s.admin, { stack: STACK, project: '/repo/a', kind: 'anthropic', credential: CANARY });
    const locked = await lockSprites(s.admin, { stack: STACK, tokenIds: [s.tokens.host.id] });
    expect(locked.connectorsDeleted).toHaveLength(1);
    await expect(s.host.listSprites()).rejects.toMatchObject({ status: 401 });
  });

  it('a platform that answers slowly cannot hold Lock past its budget: every request is bounded, and the cold stop always follows (review blocker 7)', async () => {
    const s = await stack();
    const ws = await s.workspace('/repo/a', 'op1');
    for (let i = 0; i < 3; i++) await s.admin.createCheckpoint(ws);
    s.fake.checkpointDeleteLatencyMs = 5_000; // each delete would hold the real client up to its 120 s timeout
    const lock = new SpritesWorkspaceApi({ stack: STACK, release: '1', templateCheckpoint: s.template.checkpoint, host: s.host, fork: s.host, meta: new SpritesMetaStore(null), hooks: { onBoot: () => {}, onInvalidate: () => {} }, checkpointBudgetMs: 400, pollMs: 1 });
    const t0 = Date.now();
    await lock.stopMachine('', ws);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(s.fake.get(ws).status).toBe('cold');
  });

  it('a lease renewal never wakes a workspace that stopped itself (a host that thaws with a stale view; SP check S2-27)', async () => {
    const s = await stack();
    const ws = await s.workspace('/repo/a', 'op1');
    await s.host.stopSprite(ws, { cold: true }); // its lease ran out while the host was frozen
    const startedAt = s.fake.get(ws).lastStartAt;
    await s.compute.renewHold('', ws, 300_000);
    expect(s.fake.get(ws).status).toBe('cold');
    expect(s.fake.get(ws).lastStartAt).toBe(startedAt);
  });

  it('a stopped tainted Sprite keeps no checkpoint, and a checkpoint of a running one holds no boot key or token (SP check S2-16, fake sprites)', async () => {
    const s = await stack();
    const ws = await s.workspace('/repo/a', 'op1');
    expect(bootCredentials(s.fake.get(ws)).token).toMatch(/^sbm_/);
    const cp = await s.admin.createCheckpoint(ws);
    await s.admin.forkSprite(ws, cp.id, recoveryName(ws, 1));
    const fork = s.fake.get(recoveryName(ws, 1));
    expect([fork.disk.has(BOOT_KEY_PATH), fork.disk.has(BOOT_TOKEN_PATH), fork.tmpfs.size]).toEqual([false, false, 0]);
    await s.compute.stopMachine('', ws);
    expect(s.fake.get(ws).checkpoints).toHaveLength(0);
  });

  it('recovery from a checkpoint runs from the Mac with a one-workspace token, revoked after; the host adopts the result (SP check S4-16, fake sprites)', async () => {
    const s = await stack();
    const ws = await s.workspace('/repo/a', 'op1');
    s.fake.get(ws).disk.set('/work/checkout/x', 'work');
    await s.admin.createCheckpoint(ws);
    const minted: string[] = [];
    const r = await recoverFromCheckpoint(s.admin, { stack: STACK, workspace: ws, api: (t) => (minted.push(t), new SpritesHttp(t, s.server.url)) });
    expect(r.recovered).toBe(recoveryName(ws, 1));
    expect(s.fake.get(r.recovered).disk.get('/work/checkout/x')).toBe('work');
    await expect(new SpritesHttp(minted[0]!, s.server.url).listSprites()).rejects.toMatchObject({ status: 401 });
    expect(await s.host.getSprite(r.recovered)).not.toBeNull();
    await expect(recoverFromCheckpoint(s.host, { stack: STACK, workspace: ws })).rejects.toBeInstanceOf(SpritesApiError); // the host cannot mint it
  });
});

describe('the dollar budget and usage (§21.9)', () => {
  it('prices usage at list rates and refuses a stale reading for a running workspace, so no lease is renewed (SP checks S2-23, S2-24 and S2-30, fake sprites)', async () => {
    const s = await stack();
    const ws = await s.workspace('/repo/a', 'op1');
    s.fake.get(ws).keepAwakeUntil = s.fake.now() + 3_600_000;
    s.fake.tick(10 * 60_000);
    const cents = await s.compute.monthCents('', s.fake.now() - 86_400_000);
    // 10 awake idle minutes: about half a cent, mostly storage writes (§21.9).
    expect(cents).toBeGreaterThan(0.3);
    expect(cents).toBeLessThan(0.8);
    expect(rowCents({ sprite: 'x', cpuSec: 3600, memoryByteSec: 0, hotStorageByteSec: 0, writeRequests: 0, lastRecordedAt: 0 })).toBeCloseTo(3.85, 5);
    s.fake.usage.get(ws)!.at = s.fake.now() - 10 * 60_000; // the platform stopped reporting
    await expect(s.compute.monthCents('', 0)).rejects.toThrow(/stale/);
    const meterOnly = new SpritesWorkspaceApi({ stack: STACK, release: '1', templateCheckpoint: 'v1', host: s.host, fork: s.host, meta: new SpritesMetaStore(null), hooks: { onBoot: () => {}, onInvalidate: () => {} } });
    await expect(meterOnly.monthCents('', 0)).rejects.toThrow(/no usage token/);
  });

  it('a workspace started moments ago, with no usage row yet, does not fail the reading, so a budget stop is not held back (rerun, SP check S2-23)', async () => {
    const s = await stack();
    const old = await s.workspace('/repo/a', 'op1');
    s.fake.get(old).keepAwakeUntil = s.fake.now() + 3_600_000;
    s.fake.tick(10 * 60_000); // `old` has a fresh row
    const fresh = await s.workspace('/repo/b', 'op2'); // just made: no row yet
    expect(s.fake.usage.get(fresh)).toBeUndefined();
    expect(await s.compute.monthCents('', 0)).toBeGreaterThan(0);
    // Past the window, a running workspace with no fresh row is still unknown, and the reading fails (§2.4).
    s.fake.get(fresh).keepAwakeUntil = s.fake.now() + 3_600_000;
    s.fake.tick(6 * 60_000);
    s.fake.usage.get(fresh)!.at = s.fake.now() - 6 * 60_000;
    await expect(s.compute.monthCents('', 0)).rejects.toThrow(/stale/);
  });

  it('usage comes from the platform, so a host that lost its own records still counts it (SP check S2-26, fake sprites)', async () => {
    const s = await stack();
    const ws = await s.workspace('/repo/a', 'op1');
    s.fake.get(ws).keepAwakeUntil = s.fake.now() + 3_600_000;
    s.fake.tick(5 * 60_000);
    const before = await s.compute.monthCents('', 0);
    const fresh = new SpritesWorkspaceApi({ stack: STACK, release: '1', templateCheckpoint: 'v1', host: s.host, fork: s.host, usage: new SpritesHttp(s.tokens.usage.token, s.server.url), meta: new SpritesMetaStore(null), hooks: { onBoot: () => {}, onInvalidate: () => {} }, now: () => s.fake.now() });
    expect(await fresh.monthCents('', 0)).toBeCloseTo(before, 6);
    await expect(new SpritesHttp(s.tokens.host.token, s.server.url).usage('2026-01-01T00:00:00Z')).rejects.toMatchObject({ status: 403 });
  });
});

describe('the audits (§21.12)', () => {
  it('flags only Sprites-made WireGuard peers (SP checks S2-28 and S2-31, fake sprites)', () => {
    const list = ['│ NAME                          │ REGION │ PEER IP │', '│ sprites-47e94f6d1ea7          │ iad    │ fdaa::1 │', '│ interactive-MacBook-Pro-01M5  │ sjc    │ fdaa::2 │'].join('\n');
    expect(spritesPeers(list)).toEqual(['sprites-47e94f6d1ea7']);
  });

  it('flags a workspace URL that is not private (SP check S2-41, fake sprites)', async () => {
    const s = await stack();
    const ws = await s.workspace('/repo/a', 'op1');
    expect(urlPosture(await s.admin.listSprites(), STACK)).toEqual([]);
    s.fake.get(ws).url = { auth: 'public', privateAccess: 'admins' };
    expect(urlPosture(await s.admin.listSprites(), STACK)).toEqual([{ name: ws, auth: 'public', privateAccess: 'admins' }]);
  });

  it('deploy keeps one stack root, mints the host’s tokens under it into the host Sprite’s env file, grants the workspaces its link, sets limits, flags org tokens it did not make, and builds the template under the setup policy (SP checks X-4 and X-5, fake sprites) (§21.24)', async () => {
    const server = await startFakeSprites();
    cleanup.push(() => server.close());
    server.fake.onExec(rekeyHandler());
    // The setup script's apt-get needs the package mirrors; under a deny-all policy it fails, as on a real Sprite (review blocker 2).
    server.fake.onExec((sp, argv) => (argv[0] === 'sh' && /sha256sum|base64 -d/.test(argv[2] ?? '') && !/host-ready|env-ready|sideboard-cloud-host/.test(argv[2] ?? '') ? (/apt-get/.test(argv[2] ?? '') && !server.fake.allowsHost(sp.name, 'archive.ubuntu.com') ? { exitCode: 100, stdout: '', stderr: 'E: Failed to fetch http://archive.ubuntu.com/ubuntu' } : { exitCode: 0, stdout: 'template-ready\n', stderr: '' }) : null));
    const stray = server.fake.orgToken('Sprite SDK Token');
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-deploy-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = { ...defaultStackConfig({ name: 'sbsp', release: '0.9.1', org: 'personal', spritesOrg: 'matt-levine-454' }) };
    writeStackConfig(config, dir);
    const fly = await spriteHost(server);
    const out: string[] = [];
    const deps = {
      fly,
      relay: { origin: '', relayUrl: '', accountToken: '' },
      resolveImage: async () => '',
      dir,
      out: (l: string) => out.push(l),
      sprites: {
        flyLoginToken: async () => server.fake.flyLogin,
        mintOrgToken: async (_fly: string, _org: string, description: string) => (await import('./sprites-http.js')).mintOrgToken(server.fake.flyLogin, 'matt-levine-454', description, server.url),
        api: (t: string) => new SpritesHttp(t, server.url),
        bundle: async () => Buffer.from('bundle'),
      },
    };
    const r = await convergeSpritesWorkspaces(deps as never, config);
    // The stray token is flagged; the host Sprite's own access token (this command's) is not.
    expect(r.unexpectedTokens).toEqual([server.fake.tokens.get([...server.fake.tokens.values()].find((t) => t.token === stray)!.id)!.id]);
    const secrets = hostEnvFile(server).secrets;
    expect(Object.keys(secrets).sort()).toEqual(['SIDEBOARD_CLOUD_SPRITES', 'SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN', 'SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN', 'SIDEBOARD_CLOUD_SPRITES_USAGE_TOKEN']);
    expect(JSON.parse(secrets.SIDEBOARD_CLOUD_SPRITES!)).not.toHaveProperty('hostUrl');
    // stack.toml's idle_stop reaches the host's pool (§21.24c); before, the host always fell back to six minutes.
    expect(JSON.parse(secrets.SIDEBOARD_CLOUD_SPRITES!).idleStopMs).toBe(15 * 60_000);
    expect(parseSpritesEnv(secrets.SIDEBOARD_CLOUD_SPRITES)?.config.idleStopMs).toBe(15 * 60_000);
    // No credential in any service's env: the API returns that in plain text and a checkpoint holds it.
    for (const svc of ['http', 'link']) expect(JSON.stringify(server.fake.plane.serviceDef('sbsp-host', svc) ?? {})).not.toMatch(/fm2_|SIDEBOARD_CLOUD_SPRITES_/);
    expect(server.fake.get('sbsp-host').services.get('link')?.running).toBe(true);
    // The workspaces' way in: exactly one grant, from the stack's label to `link` on the host Sprite by name.
    expect([...server.fake.plane.grants.values()]).toEqual([{ id: 'sbsp-link', service: 'link', sourceLabels: ['sbsp-all'], targetLabels: ['sprite.sprite:sbsp-host'], description: 'sideboard sbsp: workspaces to the cloud host' }]);
    expect(await hostPosture(new SpritesHttp(server.fake.orgToken(), server.url), 'sbsp')).toEqual([]);
    const host = new SpritesHttp(secrets.SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN!, server.url);
    await host.listSprites(); // alive after deploy: its root was kept
    await expect(host.getSprite('sbsp-host')).rejects.toMatchObject({ status: 403 }); // the host's own token cannot touch the host Sprite
    expect((readMacCloudState(dir).stack?.sprites as { root: string }).root).toBe(r.root);
    // The setup's package access is gone before the checkpoint: the template, and so every fork, has the deny-all base.
    expect(server.fake.get(r.template).policy).toEqual([{ action: 'deny', domain: '*' }]);
    // Lock's revoke of that root ends every stack token.
    await lockSprites(new SpritesHttp(server.fake.orgToken(), server.url), { stack: 'sbsp', tokenIds: [r.root] });
    await expect(host.listSprites()).rejects.toMatchObject({ status: 401 });
  });
});

describe('deploy’s cutover (review blocker 6)', () => {
  it('a failure after the host has the new tokens never revokes them: the new root lives, and status finishes the rest', async () => {
    const server = await startFakeSprites();
    cleanup.push(() => server.close());
    server.fake.onExec(rekeyHandler());
    server.fake.onExec((_s, argv) => (argv[0] === 'sh' && /sha256sum|base64 -d/.test(argv[2] ?? '') && !/host-ready|env-ready|sideboard-cloud-host/.test(argv[2] ?? '') ? { exitCode: 0, stdout: 'template-ready\n', stderr: '' } : null));
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-cutover-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const config = defaultStackConfig({ name: 'sbsp', release: '0.9.1', org: 'personal', spritesOrg: 'matt-levine-454' });
    writeStackConfig(config, dir);
    const fly = await spriteHost(server);
    // The Sprites API fails transiently from the moment the host's secrets change until the run ends (spend limits list the Sprites; the audit lists tokens).
    let cutover = false;
    const setSecrets = fly.setSecrets.bind(fly);
    fly.setSecrets = async (app: string, values: Record<string, string>) => ((cutover = true), setSecrets(app, values));
    const flaky = (t: string) => {
      const api = new SpritesHttp(t, server.url);
      const after = () => cutover;
      return new Proxy(api, {
        get(target, prop, recv) {
          const v = Reflect.get(target, prop, recv) as unknown;
          if ((prop === 'listSprites' || prop === 'listTokens' || prop === 'revokeToken') && after()) return async () => Promise.reject(new SpritesApiError(503, 'unavailable', 'try again'));
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
    };
    const out: string[] = [];
    const deps = {
      fly,
      relay: { origin: '', relayUrl: '', accountToken: '' },
      resolveImage: async () => '',
      dir,
      out: (l: string) => out.push(l),
      sprites: {
        flyLoginToken: async () => server.fake.flyLogin,
        mintOrgToken: async (_fly: string, _org: string, description: string) => ((cutover = false), (await import('./sprites-http.js')).mintOrgToken(server.fake.flyLogin, 'matt-levine-454', description, server.url)),
        api: flaky,
        bundle: async () => Buffer.from('bundle'),
      },
    };
    const first = await convergeSpritesWorkspaces(deps as never, config);
    const second = await convergeSpritesWorkspaces(deps as never, config); // a redeploy: the first root becomes pending
    expect(second.root).not.toBe(first.root);
    expect(out.some((l) => /failed .*status retries it/.test(l))).toBe(true);
    const host = new SpritesHttp(hostEnvFile(server).secrets.SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN!, server.url);
    await host.listSprites(); // the active host's token is alive
    const st = readMacCloudState(dir).stack?.sprites as { root: string; pendingRevoke: string[] };
    expect(st.root).toBe(second.root);
    expect(st.pendingRevoke).toEqual([first.root]);
    // A failure before the cutover still revokes its own root.
    // Here the link grant step fails (it runs before the host's env file changes).
    const noGrants = (t: string) => new Proxy(new SpritesHttp(t, server.url), { get: (target, prop, recv) => (prop === 'listGrants' ? async () => Promise.reject(new Error('grants unavailable')) : ((v) => (typeof v === 'function' ? v.bind(target) : v))(Reflect.get(target, prop, recv))) });
    const before = readMacCloudState(dir).stack?.sprites as { root: string };
    const broken = { ...deps, sprites: { ...deps.sprites, api: noGrants } };
    await expect(convergeSpritesWorkspaces(broken as never, config)).rejects.toThrow('grants unavailable');
    expect((readMacCloudState(dir).stack?.sprites as { root: string }).root).toBe(before.root);
    // Its own root was revoked: the live roots are the second deploy's and the first's (still pending revoke), nothing new.
    const roots = [...server.fake.tokens.values()].filter((t) => t.description === 'sideboard sbsp stack root' && !t.revoked);
    expect(roots.map((t) => t.id).sort()).toEqual([first.root, second.root].map((id) => id.split(':').at(-1)).sort());
    await host.listSprites(); // still the second deploy's, untouched
  });
});

describe('stack.toml provider (§21.15)', () => {
  it('new stacks default to Sprites; a file deployed before the setting keeps Machines', () => {
    expect(defaultStackConfig({ name: 'matt', release: '0.1.0', org: 'o' }).workspaces.provider).toBe('sprites');
    const old = formatStackConfig(defaultStackConfig({ name: 'matt', release: '0.1.0', org: 'o' })).replace(/^provider\s+=\s+"sprites".*$/m, '');
    expect(parseStackConfig(old).workspaces.provider).toBe('machines');
    expect(parseStackConfig(formatStackConfig(defaultStackConfig({ name: 'matt', release: '0.1.0', org: 'o', spritesOrg: 'org-1' }))).sprites.org).toBe('org-1');
  });
});

/** A deployed host Sprite, through the same adapter the CLI uses (§21.24): created, bundle checked, `link` running. */
async function spriteHost(server: FakeSpritesServer): Promise<SpritesHostFly> {
  server.fake.onExec(hostGuest());
  const bundle = Buffer.from('host bundle');
  const fly = new SpritesHostFly({ stack: 'sbsp', flyOrg: 'personal', spendLimitCents: 2000, spritesOrg: 'matt-levine-454', birth: memoryBirthRecord(), admin: async () => orgSession(async (d) => server.fake.orgToken(d), (t) => new SpritesHttp(t, server.url), hostAccessDescription('sbsp')), hostBundle: async () => bundle });
  await fly.createApp({ name: 'sbsp-host', org: 'personal', network: 'sbsp-cloud' });
  await fly.createMachine('sbsp-host', { name: 'sbsp-host', region: 'iad', image: hostBundleImage(bundle), env: { SIDEBOARD_CLOUD_LABEL: 'sbsp' }, guest: { cpuKind: 'shared', cpus: 1, memoryMb: 256 }, mount: { volume: 'host_data', path: '/data' }, metadata: { 'sideboard-stack': 'sbsp', 'sideboard-role': 'host', 'sideboard-release': '0.9.1' }, services: [], restart: 'always' });
  return fly;
}

const hostEnvFile = (server: FakeSpritesServer) => JSON.parse(server.fake.get('sbsp-host').disk.get(HOST_ENV_PATH)!) as { version: number; env: Record<string, string>; secrets: Record<string, string> };
