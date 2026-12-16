import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { destroy } from '../cli/manage.js';
import { adoptMachineByHand, recover } from '../cli/recover.js';
import type { SpritesMacDeps } from '../cli/sprites-mac.js';
import { MacCloudAgent } from '../mac-agent.js';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { defaultStackConfig, writeStackConfig } from '../stack-config.js';
import { FakeFly } from '../testing/fake-fly.js';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { startCloudStack, type CloudStack } from '../testing/cloud-stack.js';
import { connectProjectKey } from './connectors.js';
import { workspaceSpriteName } from './naming.js';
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

/** A deployed Sprites stack as `deploy` leaves it: a root, its three tokens, a template, a running workspace with checkpoints, a connector. */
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
  return { root, ws, host, template };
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
    const deps = { fly: new FakeFly({}), relay: { origin: '', relayUrl: '', accountToken: '' }, resolveImage: async () => '', dir, out: () => {}, sprites: { ...macDeps(server, failingRevoke(failing)), bundle: async () => Buffer.from(''), exposeRoute: async () => '' } };

    await expect(destroy(deps as never, STACK)).rejects.toThrow(/Run sideboard cloud destroy again/);
    expect((readMacCloudState(dir).stack?.sprites as { pendingRevoke: string[] }).pendingRevoke).toEqual([d.root]);
    await d.host.listSprites();

    failing.clear();
    await destroy(deps as never, STACK);
    await expect(d.host.listSprites()).rejects.toMatchObject({ status: 401 });
    expect([...server.fake.sprites.keys()]).toEqual([other]);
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
      sprites: { ...macDeps(server, (api) => new Proxy(api, { get: (t, p, r) => ((spritesCalls.push(String(p)), Reflect.get(t, p, r) as (...a: unknown[]) => unknown).bind?.(t) ?? Reflect.get(t, p, r)) })), bundle: async () => Buffer.from(''), exposeRoute: async () => '' },
    };
    await expect(recover(deps as never, { confirm: STACK })).rejects.toThrow(/not available for cloud workspaces on Sprites.*Nothing was changed/);
    await expect(adoptMachineByHand(deps as never, 'm1')).rejects.toThrow(/not available for cloud workspaces on Sprites/);
    expect(relayCalls).toEqual([]);
    expect(fly.calls).toEqual([]);
    expect(spritesCalls).toEqual([]);
    expect(JSON.stringify(readMacCloudState(dir))).toBe(before);
    await d.host.listSprites(); // the stack's tokens are untouched
  });
});
