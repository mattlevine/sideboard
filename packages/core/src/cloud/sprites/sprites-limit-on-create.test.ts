import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { limitNewWorkspaces, limitSeenWorkspaces, type SpritesMacDeps } from '../cli/sprites-mac.js';
import { updateMacCloudState } from '../mac-state.js';
import { defaultStackConfig, writeStackConfig } from '../stack-config.js';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { birthOf } from './host-sprite.js';
import { mintOrgToken, SpritesHttp } from './sprites-http.js';

// A Mac-side create sets the new workspace's spend limit at once (the host's tokens cannot, §21.9),
// so Settings → Cloud's per-workspace limit is in force before its first turn (docs/cloud-preview.md).
const STACK = 'sbsp';
const ORG = 'matt-levine-454';
let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const macDeps = (server: FakeSpritesServer): SpritesMacDeps => ({
  flyLoginToken: async () => server.fake.flyLogin,
  mintOrgToken: (_fly, org, description) => mintOrgToken(server.fake.flyLogin, org, description, server.url),
  api: (t) => new SpritesHttp(t, server.url),
});

const CREATED = `${STACK}-ws-w-p1aaaaaa-aaaaaaaaaa`;

async function stack(seed = true) {
  const server = await startFakeSprites();
  cleanup.push(() => server.close());
  const dir = mkdtempSync(join(tmpdir(), 'sbsp-limit-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeStackConfig(defaultStackConfig({ name: STACK, release: '0.9.1', org: 'personal', spritesOrg: ORG }), dir);
  const admin = new SpritesHttp(await mintOrgToken(server.fake.flyLogin, ORG, 'seed', server.url), server.url);
  if (seed) await admin.createSprite({ name: CREATED });
  await admin.createSprite({ name: 'other-sprite' });
  // The stack's host, created from this Mac (its birth recorded): spend limits change workspaces only under it (third review).
  await admin.createSprite({ name: `${STACK}-host` });
  updateMacCloudState((st) => ({ ...st, stack: { sprites: { hostBirth: { ...birthOf(server.fake.view(server.fake.get(`${STACK}-host`))), stack: STACK, org: ORG }, deployedFor: { stack: STACK, org: ORG } } } }), dir);
  return { server, dir };
}

describe('the spend limit on a workspace made from this Mac', () => {
  it('is set at once on the stack’s workspaces, and nowhere else', async () => {
    const { server, dir } = await stack();
    expect(await limitNewWorkspaces(dir, macDeps(server), CREATED)).toBeNull();
    expect(server.fake.sprites.get(CREATED)!.spendLimitCents).toBe(2000);
    expect(server.fake.sprites.get('other-sprite')!.spendLimitCents).toBeNull();
    // Its short-lived org token is revoked afterwards.
    expect([...server.fake.tokens.values()].filter((t) => t.description === `sideboard ${STACK} spend limit` && !t.revoked)).toEqual([]);
  });

  it('says to run cloud status when it cannot, and does nothing on a locked stack', async () => {
    const { server, dir } = await stack();
    const noLogin = { ...macDeps(server), flyLoginToken: async () => { throw new Error('No Fly login on this Mac (fly auth login).'); } };
    expect(await limitNewWorkspaces(dir, noLogin, CREATED)).toBe('Its spend limit is not set yet (No Fly login on this Mac (fly auth login)). Run sideboard cloud status to set it.');
    updateMacCloudState((st) => ({ ...st, stack: { sprites: { lockedAt: 1 } } }), dir);
    expect(await limitNewWorkspaces(dir, macDeps(server), CREATED)).toBeNull();
    expect(server.fake.sprites.get(CREATED)!.spendLimitCents).toBeNull();
  });

  it('warns when the new Sprite is not among those limited, though the call succeeded', async () => {
    // An empty listing (Sprites lags, or the name is wrong): nothing was limited, so it is not "set".
    const { server, dir } = await stack(false);
    expect(await limitNewWorkspaces(dir, macDeps(server), CREATED)).toBe(`Its spend limit is not set yet (Sprites did not list ${CREATED} yet). Run sideboard cloud status to set it.`);
    // No name from the host at all.
    expect(await limitNewWorkspaces(dir, macDeps(server), undefined)).toMatch(/did not name the new Sprite/);
  });
});

describe('the spend limit on a workspace the phone made (C11)', () => {
  const a = { workspaceId: 'ws_a', machineId: CREATED };

  it('is set when this Mac first sees it, once; a failure is reported and tried again later', async () => {
    const { server, dir } = await stack();
    const noLogin = { ...macDeps(server), flyLoginToken: async () => { throw new Error('no login.'); } };
    const at = 1_000_000;
    expect(await limitSeenWorkspaces(dir, noLogin, [a], at)).toEqual({ ws_a: 'no login' });
    // Not again at once.
    expect(await limitSeenWorkspaces(dir, macDeps(server), [a], at + 60_000)).toBeNull();
    expect(server.fake.sprites.get(CREATED)!.spendLimitCents).toBeNull();
    expect(await limitSeenWorkspaces(dir, macDeps(server), [a], at + 11 * 60_000)).toEqual({});
    expect(server.fake.sprites.get(CREATED)!.spendLimitCents).toBe(2000);
    // Saved: a workspace already covered asks Fly for nothing.
    expect(await limitSeenWorkspaces(dir, noLogin, [a], at + 12 * 60_000)).toEqual({});
  });

  it('does not count a workspace whose Sprite was not listed, or is still being made', async () => {
    const { server, dir } = await stack(false);
    const at = 1_000_000;
    const making = { workspaceId: 'ws_b', creating: true };
    expect(await limitSeenWorkspaces(dir, macDeps(server), [a, making], at)).toEqual({ ws_a: `Sprites did not list ${CREATED} yet`, ws_b: 'its Sprite is still being made' });
    // The Sprite appears: it is limited on the next try.
    const admin = new SpritesHttp(await mintOrgToken(server.fake.flyLogin, ORG, 'later', server.url), server.url);
    await admin.createSprite({ name: CREATED });
    expect(await limitSeenWorkspaces(dir, macDeps(server), [a], at + 11 * 60_000)).toEqual({});
    expect(server.fake.sprites.get(CREATED)!.spendLimitCents).toBe(2000);
  });
});
