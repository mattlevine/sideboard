import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { destroy } from '../cli/manage.js';
import { adoptMachineByHand, recover } from '../cli/recover.js';
import { lockSpritesStack, macBirthRecord, type SpritesMacDeps } from '../cli/sprites-mac.js';
import { lockCloud } from '../client/client-flows.js';
import { lockResultText, MemoryClientStore, SPRITES_MAC_HALF_TEXT } from '../client/client-state.js';
import { generateSigningKeyPair } from '../keys.js';
import { MacCloudAgent } from '../mac-agent.js';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { defaultStackConfig, writeStackConfig } from '../stack-config.js';
import { FakeFly } from '../testing/fake-fly.js';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { hostGuest } from '../testing/sprites-host-guest.js';
import { connectProjectKey } from './connectors.js';
import { hostAccessDescription, hostBundleImage, orgSession, SpritesHostFly } from './host-fly.js';
import { ensureLinkGrant } from './host-sprite.js';
import { automationSpriteName, workspaceSpriteName } from './naming.js';
import { ensureTemplate, mintStackTokens } from './provision.js';
import { SpritesApiError, type SpritesApi } from './sprites-api.js';
import { mintOrgToken, SpritesHttp } from './sprites-http.js';

/**
 * The Mac's half of Lock and `destroy` on Sprites (review blocker 4), through
 * the production entry points: MacCloudAgent.lockMyCloud (the desktop's Lock)
 * and the CLI's `destroy`, against the fake platform.
 */

const STACK = 'sbsp';
const ORG = 'matt-levine-454';
let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

/**
 * A deployed Sprites stack as `deploy` leaves it: a root, its three tokens, a template, a running workspace with
 * checkpoints, a connector, and the host Sprite (§21.24) with its link grant and the workspace's open link.
 */
async function deployed(server: FakeSpritesServer, dir: string) {
  writeStackConfig(defaultStackConfig({ name: STACK, release: '0.9.1', org: 'personal', spritesOrg: ORG }), dir);
  const description = `sideboard ${STACK} stack root`;
  const admin = new SpritesHttp(await mintOrgToken(server.fake.flyLogin, ORG, description, server.url), server.url);
  const root = (await admin.listTokens()).find((t) => t.description === description)!.id;
  const template = await ensureTemplate(admin, { stack: STACK, release: '1', policy: [{ action: 'deny', domain: '*' }] });
  const tokens = await mintStackTokens(admin, { stack: STACK, release: '1', maxSprites: 4 });
  const ws = workspaceSpriteName(STACK, '/repo/a', 'op1');
  await new SpritesHttp(tokens.fork.token, server.url).forkSprite(template.name, template.checkpoint, ws);
  await admin.startSprite(ws);
  for (let i = 0; i < 2; i++) await admin.createCheckpoint(ws);
  await connectProjectKey(admin, { stack: STACK, project: '/repo/a', kind: 'anthropic', credential: 'SBX_CANARY_mac' });
  updateMacCloudState((st) => ({ ...st, stack: { ...(st.stack ?? {}), sprites: { root, tokenIds: [tokens.fork.id, tokens.host.id, tokens.usage.id] } } }), dir);
  const host = new SpritesHttp(tokens.host.token, server.url);
  // The host Sprite, through the adapter the CLI uses; the grant; and the workspace's open link to it.
  server.fake.onExec(hostGuest());
  const bundle = Buffer.from('host bundle');
  const hostFly = new SpritesHostFly({ stack: STACK, flyOrg: 'personal', spendLimitCents: 2000, spritesOrg: ORG, birth: macBirthRecord(dir), admin: async () => orgSession(async (d) => server.fake.orgToken(d), (t) => new SpritesHttp(t, server.url), hostAccessDescription(STACK)), hostBundle: async () => bundle });
  await hostFly.createApp({ name: `${STACK}-host`, org: 'personal', network: `${STACK}-cloud` });
  await hostFly.createMachine(`${STACK}-host`, { name: `${STACK}-host`, region: 'iad', image: hostBundleImage(bundle), env: {}, guest: { cpuKind: 'shared', cpus: 1, memoryMb: 256 }, mount: { volume: 'host_data', path: '/data' }, metadata: { 'sideboard-stack': STACK, 'sideboard-role': 'host', 'sideboard-release': '0.9.1' }, services: [], restart: 'always' });
  await ensureLinkGrant(admin, STACK);
  const link = server.fake.plane.openLink(ws, `${STACK}-host`, 'link')!;
  return { root, ws, host, template, hostFly, link };
}

function macDeps(server: FakeSpritesServer, wrap: (api: SpritesApi) => SpritesApi = (a) => a): SpritesMacDeps {
  return {
    flyLoginToken: async () => server.fake.flyLogin,
    mintOrgToken: (_fly, org, description) => mintOrgToken(server.fake.flyLogin, org, description, server.url),
    api: (t) => wrap(new SpritesHttp(t, server.url)),
  };
}

/** The Sprites API refuses `revokeToken` for the ids in `failing` (a transient platform error). */
const failingRevoke = (failing: Set<string>) => (api: SpritesApi) =>
  new Proxy(api, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv) as unknown;
      if (prop === 'revokeToken') return async (id: string) => (failing.has(id) ? Promise.reject(new SpritesApiError(503, 'unavailable', 'try again')) : target.revokeToken(id));
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });

describe('Lock my cloud on Sprites, the Mac’s half (review blocker 4)', () => {
  let stack: CloudStack | null = null;
  let agent: MacCloudAgent | null = null;
  afterEach(async () => {
    agent?.stop();
    agent = null;
    await stack?.close();
    stack = null;
  });

  it('the desktop’s Lock revokes the stack root, deletes the Connectors and cold-stops a running workspace; a failed revoke is kept and retried', async () => {
    const server = await startFakeSprites();
    cleanup.push(() => server.close());
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-mac-lock-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const d = await deployed(server, dir);
    stack = await startCloudStack();
    const s = stack;
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), dir);
    const failing = new Set([d.root]);
    agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir, spritesMac: macDeps(server, failingRevoke(failing)) });
    await agent.start();

    // The platform refuses the revoke: Lock says so, and the root stays recorded for the retry.
    const first = await agent.lockMyCloud();
    expect(first?.sprites).toMatch(/could not revoke .*Lock again/);
    expect((readMacCloudState(dir).stack?.sprites as { pendingRevoke: string[] }).pendingRevoke).toEqual([d.root]);
    await d.host.listSprites(); // still live
    expect(server.fake.get(d.ws).status).toBe('cold');
    expect(server.fake.get(d.ws).checkpoints).toHaveLength(0);
    expect(server.fake.connections.size).toBe(0);

    failing.clear();
    const second = await agent.lockMyCloud();
    expect(second?.sprites).toMatch(/stack tokens revoked/);
    await expect(d.host.listSprites()).rejects.toMatchObject({ status: 401 });
    expect((readMacCloudState(dir).stack?.sprites as { pendingRevoke: string[] }).pendingRevoke).toEqual([]);
    // Only the two short-lived lock tokens were minted, and both are gone.
    expect((await new SpritesHttp(server.fake.orgToken(), server.url).listTokens()).filter((t) => !t.revoked && t.description.includes(' lock'))).toEqual([]);
  });
});

describe('destroy on Sprites (review blocker 4)', () => {
  it('removes the stack’s Sprites, Connectors and root before local state goes; a failure keeps the root id for the retry', async () => {
    const server = await startFakeSprites();
    cleanup.push(() => server.close());
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-destroy-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const d = await deployed(server, dir);
    const other = 'other-ws-w-aaaaaaaa-bbbbbbbbbb';
    await new SpritesHttp(server.fake.orgToken(), server.url).createSprite({ name: other }); // not this stack's
    const failing = new Set([d.root]);
    const deps = { fly: d.hostFly, relay: { origin: '', relayUrl: '', accountToken: '' }, resolveImage: async () => '', dir, out: () => {}, sprites: { ...macDeps(server, failingRevoke(failing)), bundle: async () => Buffer.from('') } };

    await expect(destroy(deps as never, STACK)).rejects.toThrow(/Run sideboard cloud destroy again/);
    expect((readMacCloudState(dir).stack?.sprites as { pendingRevoke: string[] }).pendingRevoke).toEqual([d.root]);
    await d.host.listSprites();

    failing.clear();
    await destroy(deps as never, STACK);
    await expect(d.host.listSprites()).rejects.toMatchObject({ status: 401 });
    expect([...server.fake.sprites.keys()]).toEqual([other]); // the host Sprite too (§21.24)
    expect(server.fake.plane.grants.size).toBe(0);
    expect(server.fake.connections.size).toBe(0);
    expect(readMacCloudState(dir).stack).toBeUndefined();
  });
});

describe('deploy --recover on Sprites (review blocker 5)', () => {
  it('refuses before any relay, Fly or Sprites call, and changes nothing', async () => {
    const server = await startFakeSprites();
    cleanup.push(() => server.close());
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-recover-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const d = await deployed(server, dir);
    const before = JSON.stringify(readMacCloudState(dir));
    const relayCalls: string[] = [];
    const spritesCalls: string[] = [];
    const fly = new FakeFly({});
    const deps = {
      fly,
      relay: { origin: 'https://relay.invalid', relayUrl: 'wss://relay.invalid', accountToken: 't', fetchImpl: (async (url: string) => (relayCalls.push(String(url)), new Response('{}'))) as unknown as typeof fetch },
      resolveImage: async () => '',
      resolveWorkspaceImage: async () => '',
      tokens: { createDeployToken: async () => ({ id: 'x', token: 'y' }), revokeToken: async () => {} },
      dir,
      out: () => {},
      sprites: { ...macDeps(server, (api) => new Proxy(api, { get: (t, p, r) => ((spritesCalls.push(String(p)), Reflect.get(t, p, r) as (...a: unknown[]) => unknown).bind?.(t) ?? Reflect.get(t, p, r)) })), bundle: async () => Buffer.from('') },
    };
    await expect(recover(deps as never, { confirm: STACK })).rejects.toThrow(/not available for cloud workspaces on Sprites\. Lock your cloud .*run sideboard cloud destroy, then deploy again .*Nothing was changed/);
    await expect(adoptMachineByHand(deps as never, 'm1')).rejects.toThrow(/not available for cloud workspaces on Sprites/);
    expect(relayCalls).toEqual([]);
    expect(fly.calls).toEqual([]);
    expect(spritesCalls).toEqual([]);
    expect(JSON.stringify(readMacCloudState(dir))).toBe(before);
    await d.host.listSprites(); // the stack's tokens are untouched
  });
});

describe('Lock, then destroy; Lock’s order (second review)', () => {
  it('after the Mac’s Lock, destroy still removes the stack’s Sprites, though no live root is recorded', async () => {
    const server = await startFakeSprites();
    cleanup.push(() => server.close());
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-lock-destroy-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const d = await deployed(server, dir);
    expect(await lockSpritesStack(dir, macDeps(server))).toMatchObject({ failed: [] });
    expect((readMacCloudState(dir).stack?.sprites as { root?: string }).root).toBeUndefined();
    const deps = { fly: d.hostFly, relay: { origin: '', relayUrl: '', accountToken: '' }, resolveImage: async () => '', dir, out: () => {}, sprites: { ...macDeps(server), bundle: async () => Buffer.from('') } };
    await destroy(deps as never, STACK);
    expect([...server.fake.sprites.keys()]).toEqual([]); // the template, the workspace and the host are gone
    expect(server.fake.plane.grants.size).toBe(0);
    expect(readMacCloudState(dir).stack).toBeUndefined();
  });

  it('the Mac’s Lock cold-stops a running automation Sprite, and destroy removes it (docs/system/cloud-automations-sandbox.md)', async () => {
    const server = await startFakeSprites();
    cleanup.push(() => server.close());
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-lock-auto-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const d = await deployed(server, dir);
    const name = automationSpriteName(STACK, 'a1');
    const admin = new SpritesHttp(server.fake.orgToken(), server.url);
    await admin.createSprite({ name });
    await admin.startSprite(name);
    expect(server.fake.get(name).status).toBe('running');
    expect(await lockSpritesStack(dir, macDeps(server))).toMatchObject({ failed: [] });
    expect(server.fake.get(name).status).toBe('cold');
    const deps = { fly: d.hostFly, relay: { origin: '', relayUrl: '', accountToken: '' }, resolveImage: async () => '', dir, out: () => {}, sprites: { ...macDeps(server), bundle: async () => Buffer.from('') } };
    await destroy(deps as never, STACK);
    expect([...server.fake.sprites.keys()]).toEqual([]);
  });

  it('the Mac’s Lock revokes the stack root before it stops any workspace', async () => {
    const server = await startFakeSprites();
    cleanup.push(() => server.close());
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-lock-order-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    await deployed(server, dir);
    const order: string[] = [];
    const watch = (api: SpritesApi) =>
      new Proxy(api, {
        get(target, prop, recv) {
          const v = Reflect.get(target, prop, recv) as unknown;
          if (prop === 'revokeToken' || prop === 'stopSprite' || prop === 'deleteConnection') return async (...a: unknown[]) => (order.push(String(prop)), (v as (...x: unknown[]) => unknown).apply(target, a));
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
    await lockSpritesStack(dir, macDeps(server, watch));
    const first = (op: string) => order.indexOf(op);
    expect(first('revokeToken')).toBeGreaterThanOrEqual(0);
    expect(first('stopSprite')).toBeGreaterThan(first('revokeToken'));
    expect(first('stopSprite')).toBeGreaterThan(first('deleteConnection'));
  });
});

describe('Lock and the host Sprite (§21.24)', () => {
  it('the Mac’s Lock cuts every workspace’s link first, before any token is revoked; last, it deletes any host checkpoint and cold-stops the host (SP check H-5, fake sprites)', async () => {
    const server = await startFakeSprites();
    cleanup.push(() => server.close());
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-lock-host-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const d = await deployed(server, dir);
    const admin = new SpritesHttp(server.fake.orgToken(), server.url);
    await admin.createCheckpoint(`${STACK}-host`, 'should never exist'); // a checkpoint would hold the vault's disk and key
    expect(d.link.open).toBe(true);
    const order: string[] = [];
    const watch = (api: SpritesApi) =>
      new Proxy(api, {
        get(target, prop, recv) {
          const v = Reflect.get(target, prop, recv) as unknown;
          if (prop === 'deleteGrant' || prop === 'revokeToken' || prop === 'stopSprite' || prop === 'deleteCheckpoint') return async (...a: unknown[]) => (order.push(`${String(prop)} ${String(a[0])}`), (v as (...x: unknown[]) => unknown).apply(target, a));
          return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
        },
      });
    const r = await lockSpritesStack(dir, macDeps(server, watch));
    expect(r).toMatchObject({ failed: [], linkCut: true, hostStopped: true });
    expect(order[0]).toBe('deleteGrant link');
    expect(order.findIndex((o) => o.startsWith('revokeToken'))).toBeGreaterThan(0);
    expect(d.link.open).toBe(false); // the workspace's open link ended with the grant
    expect(server.fake.plane.grants.size).toBe(0);
    expect(server.fake.plane.openLink(d.ws, `${STACK}-host`, 'link')).toBeNull();
    // The host last: its checkpoint deleted while it ran, then a cold stop (memory and tmpfs cleared).
    const hostOps = order.filter((o) => o.endsWith(`${STACK}-host`));
    expect(hostOps).toEqual([`deleteCheckpoint ${STACK}-host`, `stopSprite ${STACK}-host`]);
    expect(order.indexOf(`stopSprite ${STACK}-host`)).toBeGreaterThan(order.lastIndexOf(`stopSprite ${d.ws}`)); // after every workspace; then only Lock's own token is revoked
    expect(server.fake.get(`${STACK}-host`).checkpoints).toHaveLength(0);
    expect(server.fake.get(`${STACK}-host`).status).toBe('cold');
    // A second Lock finds the grant already gone, and that is not a failure.
    expect(await lockSpritesStack(dir, macDeps(server))).toMatchObject({ failed: [], linkCut: true });
  });
});

describe('a Lock from the phone on Sprites (second review; preview limit)', () => {
  let stack: CloudStack | null = null;
  let agent: MacCloudAgent | null = null;
  afterEach(async () => {
    agent?.stop();
    agent = null;
    await stack?.close();
    stack = null;
  });

  it('the phone’s Lock says the Mac ends the Sprites tokens; the Mac, learning its device was forgotten, does so once', async () => {
    const server = await startFakeSprites();
    cleanup.push(() => server.close());
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-phone-lock-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const d = await deployed(server, dir);
    stack = await startCloudStack();
    const s = stack;
    s.host.spritesStack = true; // as startSpritesPool sets it
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), dir);
    let mints = 0;
    const deps = macDeps(server);
    agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir, spritesMac: { ...deps, mintOrgToken: (f, o, desc) => ((mints += / lock #[0-9a-f]{12}$/.test(desc) ? 1 : 0), deps.mintOrgToken(f, o, desc)) } });
    await agent.start();
    expect((await agent.approve([])).ok).toBe(true);
    const phoneKey = generateSigningKeyPair();
    const enrolled = await agent.enrollPhone(phoneKey.publicKey, 'Phone');
    const phone = s.client({ store: new MemoryClientStore({ device: phoneKey, pinnedHostKey: enrolled.hostKey }), credentials: { sessionTokens: [s.phoneSession] } });
    await phone.connect();
    await phone.openSession();
    const result = await lockCloud(phone);
    expect(result).toMatchObject({ hostConfirmed: true, macHalf: 'sprites' });
    expect(lockResultText(result)).toContain(SPRITES_MAC_HALF_TEXT);
    // The relay forgot the device: the Mac's channel closes with `forgotten`, and it runs the Sprites half.
    for (let i = 0; i < 100 && (await d.host.listSprites().then(() => 'live', () => 'revoked')) === 'live'; i++) await new Promise((r) => setTimeout(r, 100));
    // The tokens go first; the Mac records the Lock once it has also deleted the connectors and stopped the machines.
    const recorded = () => (readMacCloudState(dir).stack?.sprites as { forgottenFor?: string } | undefined)?.forgottenFor === s.deviceId;
    await until(recorded, 10_000, 'the Mac recorded the Lock it ran').catch(() => undefined);
    await expect(d.host.listSprites()).rejects.toMatchObject({ status: 401 });
    expect(server.fake.connections.size).toBe(0);
    expect((readMacCloudState(dir).stack?.sprites as { forgottenFor?: string }).forgottenFor).toBe(s.deviceId);
    // Once: a later "not found" for the same device does not run it again.
    await (agent as unknown as { reconnect(): Promise<void> }).reconnect().catch(() => {});
    await new Promise((r) => setTimeout(r, 300));
    expect(mints).toBe(1);
    phone.close();
  }, 20_000);
});
