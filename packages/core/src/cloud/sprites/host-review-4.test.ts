import { readFileSync, writeFileSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { deploy, type CloudCliDeps } from '../cli/deploy.js';
import { destroy } from '../cli/manage.js';
import { lockSpritesStack } from '../cli/sprites-mac.js';
import { cloudRotateFlyToken } from '../cli/workspaces.js';
import { lockCloud } from '../client/client-flows.js';
import { MemoryClientStore } from '../client/client-state.js';
import { generateSigningKeyPair } from '../keys.js';
import { MacCloudAgent } from '../mac-agent.js';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { defaultStackConfig, stackConfigPath, writeStackConfig } from '../stack-config.js';
import { startCloudStack, type CloudStack } from '../testing/cloud-stack.js';
import { bareHost, cliOnSprites, ORG, spritesDeps } from '../testing/host-review-harness.js';
import { workspaceSpriteName } from './naming.js';
import { mintOrgToken, SpritesHttp } from './sprites-http.js';

/**
 * The fourth review of #630 (§21.24d): `rotate fly-token` on Sprites, `destroy` with no host, and Lock from the
 * desktop's and the phone's own entry points (MacCloudAgent) against a host this Mac did not create, with an
 * `idle_stop` today's `deploy` refuses. The CLI's own entry points are tested in packages/cli (cloud-command.test.ts).
 */

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});
const track = (fn: () => Promise<void> | void) => void cleanup.push(fn);

const oldIdleStop = (dir: string) => {
  const path = stackConfigPath(dir);
  writeFileSync(path, readFileSync(path, 'utf8').replace(/idle_stop\s*=\s*"15m"/, 'idle_stop = "30s"'));
};

describe('the host on a Sprite: the fourth review of #630', () => {
  it('1: rotate fly-token refuses on a Sprites stack before it mints anything', async () => {
    const c = await cliOnSprites(track);
    const minted: string[] = [];
    const tokens: NonNullable<CloudCliDeps['tokens']> = { createDeployToken: async (app) => (minted.push(app), 'FlyV1 fm2_minted'), listTokens: async () => [], revokeToken: async () => {}, listWireguard: async () => [] };
    await expect(cloudRotateFlyToken({ ...c.deps, tokens })).rejects.toThrow(/rotate fly-token is for cloud workspaces on Fly Machines.*Nothing was changed/);
    expect(minted).toEqual([]);
  });

  it('2: destroy with no host Sprite and no record of deploying deletes nothing on Sprites, not even a same-id link grant to another Sprite', async () => {
    const c = await cliOnSprites(track);
    const ws = workspaceSpriteName('matt', '/repo/a', 'op1');
    await c.admin.createSprite({ name: ws });
    await c.admin.createGrant({ id: 'matt-link', service: 'link', sourceLabels: ['matt-all'], targetLabels: ['sprite.sprite:elsewhere'] });
    await destroy(c.deps, 'matt');
    expect(c.stack.out.join('\n')).toMatch(/Nothing on Sprites was deleted: matt-host does not exist and this Mac has no record of deploying matt there/);
    expect([c.server.fake.sprites.has(ws), (await c.admin.listGrants()).map((g) => g.targetLabels.join())]).toEqual([true, ['sprite.sprite:elsewhere']]);
  });

  it('2: a destroy that stopped after deleting the host is finished by the next one; Lock leaves a same-id grant to another Sprite', async () => {
    const c = await cliOnSprites(track);
    await deploy(c.deps, { waitForApprovalMs: 0 });
    await c.admin.createGrant({ id: 'matt-link', service: 'other', sourceLabels: ['x'], targetLabels: ['sprite.sprite:elsewhere'] });
    const relayDown = { ...c.deps, relay: { ...c.deps.relay, fetchImpl: (async () => Promise.reject(new Error('relay down'))) as typeof fetch } };
    await expect(destroy(relayDown, 'matt')).rejects.toThrow(/Deleted matt-host, but the relay did not forget the cloud device/);
    expect(c.server.fake.sprites.has('matt-host')).toBe(false);
    expect((readMacCloudState(c.dir).stack?.sprites as { hostBirth?: unknown }).hostBirth).toBeUndefined(); // the host's delete cleared it
    const late = workspaceSpriteName('matt', '/repo/a', 'late'); // a fork that landed after the first attempt
    await c.admin.createSprite({ name: late });
    await destroy(c.deps, 'matt');
    expect(c.server.fake.sprites.has(late)).toBe(false);
    expect(c.stack.out.join('\n')).toMatch(/Destroyed matt-host\. The relay forgot the cloud device/);
    // Lock's cut takes only a grant naming this stack's host; the other service's same-id grant is still there.
    const h = await bareHost(track);
    await h.admin.createGrant({ id: 'sbsp-link', service: 'link', sourceLabels: ['sbsp-all'], targetLabels: ['sprite.sprite:elsewhere'] });
    expect((await lockSpritesStack(h.dir, h.mac))?.failed).toEqual([]);
    expect((await h.admin.listGrants()).map((g) => `${g.service}/${g.id}:${g.targetLabels.join()}`)).toEqual(['link/sbsp-link:sprite.sprite:elsewhere']);
  });
});

describe('Lock from its real entry points with a host this Mac did not create and an old idle_stop (fourth review)', () => {
  let stack: CloudStack | null = null;
  let agent: MacCloudAgent | null = null;
  afterEach(async () => {
    agent?.stop();
    agent = null;
    await stack?.close();
    stack = null;
  });

  /** A deployed host, then replaced; a workspace and the link grant of the stack's names; this Mac's root; `30s`. */
  async function foreignStack() {
    const h = await bareHost(track);
    const ws = workspaceSpriteName('sbsp', '/repo/a', 'op1');
    await h.admin.createSprite({ name: ws });
    await h.admin.createGrant({ id: 'sbsp-link', service: 'link', sourceLabels: ['sbsp-all'], targetLabels: ['sprite.sprite:sbsp-host'] });
    const description = 'sideboard sbsp stack root';
    const root = new SpritesHttp(await mintOrgToken(h.server.fake.flyLogin, ORG, description, h.server.url), h.server.url);
    const rootId = [...h.server.fake.tokens.values()].find((t) => t.description === description)!.id;
    await h.admin.destroySprite('sbsp-host');
    await h.admin.createSprite({ name: 'sbsp-host' });
    writeStackConfig(defaultStackConfig({ name: 'sbsp', release: '0.9.1', org: 'personal', spritesOrg: ORG }), h.dir);
    oldIdleStop(h.dir);
    stack = await startCloudStack();
    const s = stack;
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set', stack: { ...(st.stack ?? {}), sprites: { ...((st.stack?.sprites as object) ?? {}), root: rootId } } }), h.dir);
    const untouched = async () => [h.server.fake.get(ws).status, h.server.fake.get('sbsp-host').status, (await h.admin.listGrants()).length];
    return { h, s, root, untouched };
  }

  it('the desktop’s Lock (MacCloudAgent.lockMyCloud): only this Mac’s root is revoked; the stack’s names are left alone', async () => {
    const { h, s, root, untouched } = await foreignStack();
    agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir: h.dir, spritesMac: spritesDeps(h.server) });
    await agent.start();
    const lock = await agent.lockMyCloud();
    expect(lock?.sprites).toMatch(/sbsp-host, which is not the Sprite this Mac created: only this Mac's stack tokens were revoked/);
    expect(await untouched()).toEqual(['running', 'running', 1]);
    await expect(root.listSprites()).rejects.toMatchObject({ status: 401 });
  });

  it('the phone’s Lock: the Mac follows its forgotten device, and changes nothing of the stack’s names', async () => {
    const { h, s, root, untouched } = await foreignStack();
    s.host.spritesStack = true;
    agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir: h.dir, spritesMac: spritesDeps(h.server) });
    await agent.start();
    expect((await agent.approve([])).ok).toBe(true);
    const phoneKey = generateSigningKeyPair();
    const enrolled = await agent.enrollPhone(phoneKey.publicKey, 'Phone');
    const phone = s.client({ store: new MemoryClientStore({ device: phoneKey, pinnedHostKey: enrolled.hostKey }), credentials: { sessionTokens: [s.phoneSession] } });
    await phone.connect();
    await phone.openSession();
    expect(await lockCloud(phone)).toMatchObject({ hostConfirmed: true, macHalf: 'sprites' });
    for (let i = 0; i < 100 && (await root.listSprites().then(() => 'live', () => 'revoked')) === 'live'; i++) await new Promise((r) => setTimeout(r, 100));
    await expect(root.listSprites()).rejects.toMatchObject({ status: 401 });
    expect(await untouched()).toEqual(['running', 'running', 1]);
    phone.close();
  }, 20_000);
});
