import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CloudCliDeps } from '../cli/deploy.js';
import { spritesStatusProblems } from '../cli/deploy-sprites.js';
import { macBirthRecord, type SpritesMacDeps } from '../cli/sprites-mac.js';
import { generateSigningKeyPair } from '../keys.js';
import { defaultStackConfig, readStackConfig, writeStackConfig } from '../stack-config.js';
import { hostAccessDescription, hostBundleImage, orgSession, SpritesHostFly } from '../sprites/host-fly.js';
import { isSessionToken } from '../sprites/org-session.js';
import { SpritesApiError, type SpritesApi } from '../sprites/sprites-api.js';
import { mintOrgToken, SpritesHttp } from '../sprites/sprites-http.js';
import { startCliStack } from './cli-stack.js';
import type { ExecHandler } from './fake-sprites.js';
import { startFakeSprites, type FakeSpritesServer } from './fake-sprites-http.js';
import { hostGuest } from './sprites-host-guest.js';

/**
 * The host-on-a-Sprite review tests' shared stacks (sprites/host-review*.test.ts, §21.24d): the CLI on a Sprites
 * stack with the real relay, a bare host Sprite made through the adapter, and the Mac's deps on the fake platform.
 * `track` registers each teardown with the test file's own cleanup.
 */

export const ORG = 'matt-levine-454';
type Track = (fn: () => Promise<void> | void) => void;

/** `api` with `method` refused (503) while `when(args)` holds: a transient platform error. */
export function failing(api: SpritesApi, method: keyof SpritesApi, when: (...args: unknown[]) => boolean): SpritesApi {
  return new Proxy(api, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv) as unknown;
      if (typeof v !== 'function') return v;
      const f = (v as (...a: unknown[]) => unknown).bind(target);
      return prop === method ? (...a: unknown[]) => (when(...a) ? Promise.reject(new SpritesApiError(503, 'unavailable', 'try again')) : f(...a)) : f;
    },
  });
}

export const spritesDeps = (server: FakeSpritesServer, wrap: (a: SpritesApi) => SpritesApi = (a) => a) => ({
  flyLoginToken: async () => server.fake.flyLogin,
  mintOrgToken: (_f: string, org: string, d: string) => mintOrgToken(server.fake.flyLogin, org, d, server.url),
  api: (t: string) => wrap(new SpritesHttp(t, server.url)),
  bundle: async () => Buffer.from('workspace bundle'),
});

/** The CLI on a Sprites stack: the real relay and Mac state (cli-stack.ts), the host adapter on the fake platform. */
export async function cliOnSprites(track: Track, first?: ExecHandler) {
  const stack = await startCliStack();
  track(() => stack.close());
  const server = await startFakeSprites();
  track(() => server.close());
  const execs: { sprite: string; argv: string[] }[] = [];
  server.fake.onExec((s, argv) => (execs.push({ sprite: s.name, argv }), null));
  if (first) server.fake.onExec(first);
  server.fake.onExec(hostGuest());
  const identity = generateSigningKeyPair().publicKey;
  server.fake.onExec((_s, argv) => (argv.join(' ') === 'cat /data/identity.pub' ? { exitCode: 0, stdout: `${identity}\n`, stderr: '' } : null));
  writeStackConfig(defaultStackConfig({ name: 'matt', release: '0.1.392', org: 'sideboard-stack', spritesOrg: ORG }), stack.dir);
  /** The host bundle this Mac has: a test changes it to stand for another release's build. */
  const host = { bundle: Buffer.from('host bundle') };
  const fly = new SpritesHostFly({ stack: 'matt', flyOrg: 'sideboard-stack', spendLimitCents: 2000, spritesOrg: ORG, birth: macBirthRecord(stack.dir), admin: () => orgSession(async (d) => server.fake.orgToken(d), (t) => new SpritesHttp(t, server.url), hostAccessDescription('matt')), hostBundle: async () => host.bundle });
  track(() => fly.close());
  const deps: CloudCliDeps = { ...stack.deps, fly, resolveImage: async () => hostBundleImage(host.bundle), sprites: spritesDeps(server) };
  return { stack, server, fly, deps, execs, host, dir: stack.dir, admin: new SpritesHttp(server.fake.orgToken(), server.url) };
}

/** A host Sprite created and set up through the adapter, with nothing else deployed (no root, no template). */
export async function bareHost(track: Track, wrap?: (a: SpritesApi) => SpritesApi) {
  const server = await startFakeSprites();
  track(() => server.close());
  server.fake.onExec(hostGuest());
  const dir = mkdtempSync(join(tmpdir(), 'sbsp-review-'));
  track(() => rmSync(dir, { recursive: true, force: true }));
  writeStackConfig(defaultStackConfig({ name: 'sbsp', release: '0.9.1', org: 'personal', spritesOrg: ORG }), dir);
  const bundle = Buffer.from('host bundle');
  const fly = new SpritesHostFly({ stack: 'sbsp', flyOrg: 'personal', spendLimitCents: 2000, spritesOrg: ORG, birth: macBirthRecord(dir), admin: () => orgSession(async (d) => server.fake.orgToken(d), (t) => new SpritesHttp(t, server.url), hostAccessDescription('sbsp')), hostBundle: async () => bundle });
  track(() => fly.close());
  await fly.createApp({ name: 'sbsp-host', org: 'personal', network: 'sbsp-cloud' });
  await fly.createMachine('sbsp-host', { name: 'sbsp-host', region: 'iad', image: hostBundleImage(bundle), env: {}, guest: { cpuKind: 'shared', cpus: 1, memoryMb: 256 }, mount: { volume: 'host_data', path: '/data' }, metadata: { 'sideboard-stack': 'sbsp', 'sideboard-role': 'host', 'sideboard-release': '0.9.1' }, services: [], restart: 'always' });
  const mac: SpritesMacDeps = spritesDeps(server, wrap);
  return { server, dir, fly, mac, admin: new SpritesHttp(server.fake.orgToken(), server.url) };
}

export const statusOf = (dir: string, server: FakeSpritesServer) => spritesStatusProblems({ dir, out: () => {}, sprites: spritesDeps(server) } as unknown as CloudCliDeps & { sprites: ReturnType<typeof spritesDeps> }, readStackConfig(dir)!);

/**
 * What changed on the platform since `from` (an index into `fake.calls`): every call but a read, an exec (judged by
 * `execsSince`), and the command's own session token (its mint and its revoke).
 */
export function changingCallsSince(server: FakeSpritesServer, from: number): string[] {
  const sessionToken = (id: string) => [...server.fake.tokens.values()].some((t) => t.id === id && isSessionToken(t));
  return server.fake.calls.slice(from).map((x) => x.op).filter((op) => {
    if (op.startsWith('GET ') || /\/exec$/.test(op)) return false;
    if (/^POST \/v1\/organizations\/[^/]+\/tokens$/.test(op)) return false;
    const revoke = /^DELETE \/v1\/tokens\/([^/]+)$/.exec(op);
    return !(revoke && sessionToken(revoke[1]!));
  });
}

/** Execs since `from` that are not the env tool's read-only presence check. */
export const changingExecsSince = (execs: { argv: string[] }[], from: number): string[] => execs.slice(from).map((e) => e.argv.join(' ')).filter((a) => !/echo env-present$/.test(a));

/** The host adapter the CLI would build for `stack` in `org` on this Mac (its config dir and birth record). */
export function adapterFor(c: { server: FakeSpritesServer; dir: string }, stack: string, org = ORG, track?: Track): SpritesHostFly {
  const fly = new SpritesHostFly({ stack, flyOrg: 'sideboard-stack', spendLimitCents: 2000, spritesOrg: org, birth: macBirthRecord(c.dir), admin: () => orgSession(async (d) => c.server.fake.orgToken(d), (t) => new SpritesHttp(t, c.server.url), hostAccessDescription(stack)), hostBundle: async () => Buffer.from('host bundle') });
  track?.(() => fly.close());
  return fly;
}

