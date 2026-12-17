import { afterEach, describe, expect, it } from 'vitest';
import { deploy, type CloudCliDeps } from '../cli/deploy.js';
import { spritesStatusProblems } from '../cli/deploy-sprites.js';
import { destroy } from '../cli/manage.js';
import { followForgottenDevice, limitNewWorkspaces, lockSpritesStack } from '../cli/sprites-mac.js';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { defaultStackConfig, readStackConfig, writeStackConfig } from '../stack-config.js';
import { adapterFor, cliOnSprites, ORG, spritesDeps } from '../testing/host-review-harness.js';
import { hostBundleImage } from './host-fly.js';
import { workspaceSpriteName } from './naming.js';

/**
 * The fifth review of #630 (§21.24d): every destructive command decides through the one function
 * (host-sprite.ts `stackOwnership`, keyed by stack name and Sprites org), so none changes another stack's resources.
 * Each scenario's foreign resources (Sprites, grants, connections) are snapshotted before and after each command and
 * must not change; a renamed stack's own record and host must survive too. Then: the same-id grant to another
 * Sprite, and a real retry of a half-finished teardown, which must still finish.
 */

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});
const track = (fn: () => Promise<void> | void) => void cleanup.push(fn);
type Stack = Awaited<ReturnType<typeof cliOnSprites>>;
const OTHER_ORG = 'someone-elses-org';

/** A stack's workspace (running, with a checkpoint and a $5 cap) and its link grant, as another stack would have them. */
async function resourcesOf(c: Stack, stack: string): Promise<{ sprites: string[]; grants: string[] }> {
  const ws = workspaceSpriteName(stack, '/repo/a', 'op1');
  await c.admin.createSprite({ name: ws });
  await c.admin.updateSprite(ws, { spendLimitCents: 500 });
  await c.admin.createCheckpoint(ws);
  await c.admin.createGrant({ id: `${stack}-link`, service: 'link', sourceLabels: [`${stack}-all`], targetLabels: [`sprite.sprite:${stack}-host`] });
  return { sprites: [ws], grants: [`link/${stack}-link`] };
}

/** Everything about the named resources a command could change. */
async function snapshot(c: Stack, f: { sprites: string[]; grants: string[] }) {
  const sprites = f.sprites.map((n) => (c.server.fake.sprites.has(n) ? (({ status, spendLimitCents, checkpoints, labels }) => ({ n, status, spendLimitCents, checkpoints: checkpoints.map((x) => x.id), labels }))(c.server.fake.get(n)) : { n, gone: true }));
  const grants = (await c.admin.listGrants()).filter((g) => f.grants.includes(`${g.service}/${g.id}`)).map((g) => `${g.service}/${g.id}:${g.targetLabels.join()}`);
  return { sprites, grants, connections: c.server.fake.connections.size };
}

/** The Mac deploys `stack`'s host from this Mac (its birth recorded, keyed) and records a completed workspace deploy. */
async function deployHost(c: Stack, stack: string, org = ORG): Promise<void> {
  const fly = adapterFor(c, stack, org, track);
  await fly.createApp({ name: `${stack}-host`, org: 'sideboard-stack', network: `${stack}-cloud` });
  await fly.createMachine(`${stack}-host`, { name: `${stack}-host`, region: 'iad', image: hostBundleImage(Buffer.from('host bundle')), env: {}, guest: { cpuKind: 'shared', cpus: 1, memoryMb: 256 }, mount: { volume: 'host_data', path: '/data' }, metadata: { 'sideboard-stack': stack, 'sideboard-role': 'host', 'sideboard-release': '0.1.392' }, services: [], restart: 'always' });
  updateMacCloudState((st) => ({ ...st, stack: { ...(st.stack ?? {}), sprites: { ...((st.stack?.sprites as object) ?? {}), deployedFor: { stack, org } } } }), c.dir);
}

const useStack = (c: Stack, stack: string, org = ORG) => writeStackConfig(defaultStackConfig({ name: stack, release: '0.1.392', org: 'sideboard-stack', spritesOrg: org }), c.dir);
const record = (c: Stack) => JSON.stringify((readMacCloudState(c.dir).stack?.sprites as { hostBirth?: object; deployedFor?: object } | undefined) ?? {}, ['hostBirth', 'deployedFor', 'stack', 'org', 'createdAt', 'url']);

/** Each scenario: the stack.toml in force, and what must not change. */
const SCENARIOS: [string, (c: Stack) => Promise<{ foreign: { sprites: string[]; grants: string[] }; keep?: string }>][] = [
  [
    'a foreign stack (a host this Mac did not create)',
    async (c) => {
      useStack(c, 'matt');
      const f = await resourcesOf(c, 'matt');
      await c.admin.createSprite({ name: 'matt-host' });
      return { foreign: { sprites: [...f.sprites, 'matt-host'], grants: f.grants } };
    },
  ],
  [
    'a renamed stack (deploy matt, then cloud init other, other’s host missing)',
    async (c) => {
      useStack(c, 'matt');
      await deployHost(c, 'matt');
      useStack(c, 'other');
      const f = await resourcesOf(c, 'other');
      return { foreign: { sprites: [...f.sprites, 'matt-host'], grants: f.grants }, keep: 'matt' };
    },
  ],
  [
    'the same name in another org (this Mac’s record is for another Sprites org)',
    async (c) => {
      useStack(c, 'matt', OTHER_ORG);
      await deployHost(c, 'matt', OTHER_ORG); // its birth and deploy record both name the other org
      await c.admin.destroySprite('matt-host'); // the host gone; only the record remains
      useStack(c, 'matt', ORG);
      const f = await resourcesOf(c, 'matt');
      return { foreign: f, keep: 'matt' };
    },
  ],
  [
    'a missing host after a refused Lock',
    async (c) => {
      useStack(c, 'matt');
      const f = await resourcesOf(c, 'matt');
      await c.admin.createSprite({ name: 'matt-host' });
      const refused = await lockSpritesStack(c.dir, spritesDeps(c.server));
      expect(refused?.host).toBe('not-ours');
      await c.admin.destroySprite('matt-host'); // now nothing proves the stack is someone else's
      return { foreign: f };
    },
  ],
];

const COMMANDS: [string, (c: Stack) => Promise<unknown>][] = [
  ['Lock', (c) => lockSpritesStack(c.dir, spritesDeps(c.server))],
  ['forget (after the phone’s Lock)', (c) => (updateMacCloudState((st) => ({ ...st, relay: { deviceId: 'dev-forgotten', relayUrl: 'ws://x', origin: 'http://x' } }), c.dir), followForgottenDevice(c.dir, spritesDeps(c.server)))],
  ['destroy', (c) => destroy({ ...c.deps, fly: adapterFor(c, readStackConfig(c.dir, { teardown: true })!.name, readStackConfig(c.dir, { teardown: true })!.sprites.org, track) }, readStackConfig(c.dir, { teardown: true })!.name)],
  ['status (spend caps)', (c) => spritesStatusProblems({ ...c.deps, sprites: spritesDeps(c.server) } as CloudCliDeps & { sprites: ReturnType<typeof spritesDeps> }, readStackConfig(c.dir, { teardown: true })!)],
  ['a create’s spend cap', (c) => limitNewWorkspaces(c.dir, spritesDeps(c.server), workspaceSpriteName(readStackConfig(c.dir, { teardown: true })!.name, '/repo/a', 'op1'))],
];

describe('every destructive command decides through one ownership function (fifth review)', () => {
  for (const [scenario, make] of SCENARIOS) {
    for (const [command, run] of COMMANDS) {
      it(`${command} against ${scenario}: no foreign resource changes`, async () => {
        const c = await cliOnSprites(track);
        const { foreign, keep } = await make(c);
        const before = await snapshot(c, foreign);
        const kept = record(c);
        await run(c).catch(() => undefined); // a refusal is fine; a change is not
        expect(await snapshot(c, foreign)).toEqual(before);
        if (keep) expect(record(c)).toBe(kept); // the other stack's ownership record survives
      });
    }
  }
});

describe('the link grant and a half-finished teardown (fifth review)', () => {
  it('destroy and Lock leave a same-id link grant that points at another Sprite, with an owned host', async () => {
    const c = await cliOnSprites(track);
    await deploy(c.deps, { waitForApprovalMs: 0 });
    await c.admin.createGrant({ id: 'matt-link', service: 'link', sourceLabels: ['matt-all'], targetLabels: ['sprite.sprite:elsewhere'] });
    const grants = async () => (await c.admin.listGrants()).map((g) => `${g.service}/${g.id}:${g.targetLabels.join()}`);
    expect((await lockSpritesStack(c.dir, spritesDeps(c.server)))?.failed).toEqual([]);
    expect(await grants()).toEqual(['link/matt-link:sprite.sprite:elsewhere']);
    await destroy(c.deps, 'matt'); // the CLI's path: destroySpritesStack, then the host app's deleteApp
    expect(c.server.fake.sprites.has('matt-host')).toBe(false);
    expect(await grants()).toEqual(['link/matt-link:sprite.sprite:elsewhere']);
  });

  it('a destroy that stopped after deleting the host is still finished by the next one', async () => {
    const c = await cliOnSprites(track);
    await deploy(c.deps, { waitForApprovalMs: 0 });
    const relayDown = { ...c.deps, relay: { ...c.deps.relay, fetchImpl: (async () => Promise.reject(new Error('relay down'))) as typeof fetch } };
    await expect(destroy(relayDown, 'matt')).rejects.toThrow(/the relay did not forget/);
    const late = workspaceSpriteName('matt', '/repo/a', 'late');
    await c.admin.createSprite({ name: late });
    await destroy(c.deps, 'matt');
    expect(c.server.fake.sprites.has(late)).toBe(false);
  });
});
