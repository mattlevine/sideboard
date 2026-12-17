import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { deploy, ENROLL_TOKEN_ENV, OWNER_SECRET_ENV, VAULT_KEY_ENV, type CloudCliDeps } from '../cli/deploy.js';
import { spritesStatusProblems } from '../cli/deploy-sprites.js';
import { destroy, plan, rotateVaultKey, status } from '../cli/manage.js';
import { destroySpritesStack, followForgottenDevice, lockSpritesStack, macBirthRecord, type SpritesMacDeps } from '../cli/sprites-mac.js';
import { idleMs } from '../cli/workspaces.js';
import { generateSigningKeyPair } from '../keys.js';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { defaultStackConfig, formatStackConfig, parseStackConfig, readStackConfig, writeStackConfig } from '../stack-config.js';
import { startCliStack } from '../testing/cli-stack.js';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { runHostWrapper, type WrapperWorld } from '../testing/host-wrapper-run.js';
import { verdict } from '../testing/nft-eval.js';
import type { ExecHandler } from '../testing/fake-sprites.js';
import { hostGuest } from '../testing/sprites-host-guest.js';
import { hostAccessDescription, hostBundleImage, orgSession, SpritesHostFly } from './host-fly.js';
import { CONNECTOR_UID, ensureLinkGrant, hostPosture, HOST_ENV_PATH, HOST_UID } from './host-sprite.js';
import { auditOrgTokens, unexpectedTokenLine } from './mac-ops.js';
import { workspaceSpriteName } from './naming.js';
import { openOrgSession } from './org-session.js';
import { SpritesApiError, type SpritesApi } from './sprites-api.js';
import { mintOrgToken, SpritesHttp } from './sprites-http.js';

/**
 * The security review of #630 (docs/system/self-hosted-cloud.md §21.24d): one test per reproduction, each through
 * the production path (the real `deploy`, `status`, `destroy`, the Mac's Lock, the wrapper run by a shell) against
 * the fake platform. Each fails without its fix.
 */

const ORG = 'matt-levine-454';
let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

/** `api` with `method` refused (503) while `when(args)` holds: a transient platform error. */
function failing(api: SpritesApi, method: keyof SpritesApi, when: (...args: unknown[]) => boolean): SpritesApi {
  return new Proxy(api, {
    get(target, prop, recv) {
      const v = Reflect.get(target, prop, recv) as unknown;
      if (typeof v !== 'function') return v;
      const f = (v as (...a: unknown[]) => unknown).bind(target);
      return prop === method ? (...a: unknown[]) => (when(...a) ? Promise.reject(new SpritesApiError(503, 'unavailable', 'try again')) : f(...a)) : f;
    },
  });
}

const spritesDeps = (server: FakeSpritesServer, wrap: (a: SpritesApi) => SpritesApi = (a) => a) => ({
  flyLoginToken: async () => server.fake.flyLogin,
  mintOrgToken: (_f: string, org: string, d: string) => mintOrgToken(server.fake.flyLogin, org, d, server.url),
  api: (t: string) => wrap(new SpritesHttp(t, server.url)),
  bundle: async () => Buffer.from('workspace bundle'),
});

/** The CLI on a Sprites stack: the real relay and Mac state (cli-stack.ts), the host adapter on the fake platform. */
async function cliOnSprites(first?: ExecHandler) {
  const stack = await startCliStack();
  cleanup.push(() => stack.close());
  const server = await startFakeSprites();
  cleanup.push(() => server.close());
  const execs: { sprite: string; argv: string[] }[] = [];
  server.fake.onExec((s, argv) => (execs.push({ sprite: s.name, argv }), null));
  if (first) server.fake.onExec(first);
  server.fake.onExec(hostGuest());
  const identity = generateSigningKeyPair().publicKey;
  server.fake.onExec((_s, argv) => (argv.join(' ') === 'cat /data/identity.pub' ? { exitCode: 0, stdout: `${identity}\n`, stderr: '' } : null));
  writeStackConfig(defaultStackConfig({ name: 'matt', release: '0.1.392', org: 'sideboard-stack', spritesOrg: ORG }), stack.dir);
  const bundle = Buffer.from('host bundle');
  const fly = new SpritesHostFly({ stack: 'matt', flyOrg: 'sideboard-stack', spendLimitCents: 2000, birth: macBirthRecord(stack.dir), admin: () => orgSession(async (d) => server.fake.orgToken(d), (t) => new SpritesHttp(t, server.url), hostAccessDescription('matt')), hostBundle: async () => bundle });
  cleanup.push(() => fly.close());
  const deps: CloudCliDeps = { ...stack.deps, fly, resolveImage: async () => hostBundleImage(bundle), sprites: spritesDeps(server) };
  return { stack, server, fly, deps, execs, dir: stack.dir, admin: new SpritesHttp(server.fake.orgToken(), server.url) };
}

/** A host Sprite created and set up through the adapter, with nothing else deployed (no root, no template). */
async function bareHost(wrap?: (a: SpritesApi) => SpritesApi) {
  const server = await startFakeSprites();
  cleanup.push(() => server.close());
  server.fake.onExec(hostGuest());
  const dir = mkdtempSync(join(tmpdir(), 'sbsp-review-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  writeStackConfig(defaultStackConfig({ name: 'sbsp', release: '0.9.1', org: 'personal', spritesOrg: ORG }), dir);
  const bundle = Buffer.from('host bundle');
  const fly = new SpritesHostFly({ stack: 'sbsp', flyOrg: 'personal', spendLimitCents: 2000, birth: macBirthRecord(dir), admin: () => orgSession(async (d) => server.fake.orgToken(d), (t) => new SpritesHttp(t, server.url), hostAccessDescription('sbsp')), hostBundle: async () => bundle });
  cleanup.push(() => fly.close());
  await fly.createApp({ name: 'sbsp-host', org: 'personal', network: 'sbsp-cloud' });
  await fly.createMachine('sbsp-host', { name: 'sbsp-host', region: 'iad', image: hostBundleImage(bundle), env: {}, guest: { cpuKind: 'shared', cpus: 1, memoryMb: 256 }, mount: { volume: 'host_data', path: '/data' }, metadata: { 'sideboard-stack': 'sbsp', 'sideboard-role': 'host', 'sideboard-release': '0.9.1' }, services: [], restart: 'always' });
  const mac: SpritesMacDeps = spritesDeps(server, wrap);
  return { server, dir, fly, mac, admin: new SpritesHttp(server.fake.orgToken(), server.url) };
}

const statusOf = (dir: string, server: FakeSpritesServer) => spritesStatusProblems({ dir, out: () => {}, sprites: spritesDeps(server) } as unknown as CloudCliDeps & { sprites: ReturnType<typeof spritesDeps> }, readStackConfig(dir)!);

describe('the host on a Sprite: the security review of #630', () => {
  it('1: the first deploy sets the host’s secrets before its machine exists, through the real deploy order, and they reach the env file; plan quotes the Sprite’s cost', async () => {
    const c = await cliOnSprites();
    await plan(c.deps);
    expect(c.stack.out.join('\n')).toMatch(/Estimate: \$12–16 a month for the cloud host Sprite/);
    const r = await deploy(c.deps, { waitForApprovalMs: 0 });
    expect(r.approved).toBe(false);
    const env = JSON.parse(c.server.fake.get('matt-host').disk.get(HOST_ENV_PATH)!) as { secrets: Record<string, string> };
    expect(Object.keys(env.secrets).sort()).toEqual([ENROLL_TOKEN_ENV, OWNER_SECRET_ENV, VAULT_KEY_ENV].sort());
    const host = c.execs.filter((e) => e.sprite === 'matt-host').map((e) => e.argv.join(' '));
    const at = (re: RegExp) => host.findIndex((x) => re.test(x));
    expect(at(/echo env-ready/)).toBeGreaterThanOrEqual(0);
    expect(at(/env\.cjs apply/)).toBeGreaterThan(at(/echo env-ready/)); // deploy's setSecrets, before…
    expect(at(/sideboard-host-setup\.sh/)).toBeGreaterThan(at(/env\.cjs apply/)); // …createMachine's setup
  });

  it('2: a Sprite named like the host that this Mac did not create is never adopted, deleted or stopped; status names it', async () => {
    const c = await cliOnSprites();
    await c.admin.createSprite({ name: 'matt-host' }); // anyone in the org can take the name
    await expect(deploy(c.deps, { waitForApprovalMs: 0 })).rejects.toThrow(/not this stack's/);
    await expect(destroy(c.deps, 'matt')).rejects.toThrow(/matt-host is not the Sprite this Mac created .*Nothing was deleted/);
    await expect(c.fly.deleteApp('matt-host')).rejects.toThrow(/not the Sprite this Mac created/);
    const lock = await lockSpritesStack(c.dir, spritesDeps(c.server));
    expect(lock).toMatchObject({ host: 'not-ours', hostStopped: false });
    expect(lock!.failed.join()).toMatch(/matt-host, which is not the Sprite this Mac created/);
    expect(c.server.fake.get('matt-host').status).toBe('running');
    expect(await statusOf(c.dir, c.server)).toContainEqual(expect.stringMatching(/matt-host is not the Sprite this Mac created/));
  });

  it('3: the host’s and the connector’s uids reach no 6PN address before or after the platform’s s2fly DNAT, nor the service proxy before or after s2dial; run by a real shell', () => {
    const w = runHostWrapper({}, (f) => cleanup.push(f));
    expect([w.status, w.ran]).toEqual([0, 'EXEC']);
    const pkt = (uid: number, daddr: string, dport: number, orig?: [string, number]) => verdict(w.ruleset, { uid, daddr, dport, proto: 'tcp', ...(orig ? { origDaddr: orig[0], origDport: orig[1] } : {}) });
    for (const uid of [HOST_UID, CONNECTOR_UID]) {
      expect(pkt(uid, '::1', 35311, ['fdaa:0:1:a7b::3', 5432])).toBe('drop'); // as the filter hook sees it after s2fly
      expect(pkt(uid, '::1', 35311)).toBe('drop'); // the proxy's port, dialed directly
      expect(pkt(uid, 'fdaa:0:1:a7b::3', 5432)).toBe('drop');
      expect(pkt(uid, '127.0.0.1', 44199, ['198.18.0.2', 80])).toBe('drop');
      expect(pkt(uid, '127.0.0.1', 44199)).toBe('drop');
      expect(pkt(uid, '::1', 8791)).toBe('accept'); // its own loopback
      expect(pkt(uid, '3.231.209.127', 443)).toBe('accept'); // relay, ACME, the edge tunnel
    }
    expect(pkt(0, '::1', 35311, ['fdaa:0:1:a7b::3', 5432])).toBe('accept'); // root's own
    // With no s2fly table there is nothing to translate; the 6PN rules stay.
    const noFly = runHostWrapper({ tables: ['s2dial'] }, (f) => cleanup.push(f));
    expect([noFly.status, noFly.ran]).toEqual([0, 'EXEC']);
    expect(verdict(noFly.ruleset, { uid: HOST_UID, daddr: 'fdaa::3', dport: 53, proto: 'tcp' })).toBe('drop');
  });

  it('4: the host does not start when the control socket cannot be closed or a firewall rule cannot be installed', () => {
    const worlds: WrapperWorld[] = [{ chmod: 'fail' }, { chmod: 'noop' }, { socket: false }, { failApply: true }, { tables: ['s2fly'] }, { fly: 'table ip6 s2fly {\n}' }];
    for (const world of worlds) {
      const w = runHostWrapper(world, (f) => cleanup.push(f));
      expect([JSON.stringify(world), w.status === 0, w.ran]).toEqual([JSON.stringify(world), false, '']);
      expect(w.stderr).toMatch(/sideboard-host: .*; the host does not start/);
    }
  });

  it('5: the grant audit flags a grant that admits another Sprite to the host through the cluster label, no target at all, or an unknown built-in', async () => {
    const h = await bareHost();
    await ensureLinkGrant(h.admin, 'sbsp');
    expect(await hostPosture(h.admin, 'sbsp')).toEqual([]);
    await h.admin.createSprite({ name: 'stranger', labels: ['other'] });
    for (const [id, targetLabels] of [['wide', ['sprite.cluster:default']], ['any', []], ['org', ['sprite.org:x']]] as const) {
      await h.admin.createGrant({ id, service: 'link', sourceLabels: ['other'], targetLabels: [...targetLabels] });
      if (id === 'wide') expect(h.server.fake.plane.openLink('stranger', 'sbsp-host', 'link')).not.toBeNull(); // the platform admits it
      expect((await hostPosture(h.admin, 'sbsp')).join('\n')).toMatch(new RegExp(`Grant ${id} \\(link\\) names the cloud host`));
      await h.admin.deleteGrant('link', id);
    }
    await h.admin.createGrant({ id: 'elsewhere', service: 'link', sourceLabels: ['other'], targetLabels: ['sprite.sprite:stranger'] });
    expect(await hostPosture(h.admin, 'sbsp')).toEqual([]);
  });

  it('6: Lock reports a failed host stop and keeps it retryable; the next Lock stops it', async () => {
    let refuse = true;
    const h = await bareHost((a) => failing(a, 'stopSprite', (name) => refuse && name === 'sbsp-host'));
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: 'dev-1', relayUrl: 'ws://x', origin: 'http://x' } }), h.dir);
    const text = await followForgottenDevice(h.dir, h.mac);
    expect(text).toMatch(/^Sprites: could not revoke or stop everything \(.*the host Sprite's cold stop .*\)\. Lock again/);
    expect((readMacCloudState(h.dir).stack?.sprites as { forgottenFor?: string }).forgottenFor).toBeUndefined(); // not recorded as done
    expect(h.server.fake.get('sbsp-host').status).toBe('running');
    refuse = false;
    const again = await lockSpritesStack(h.dir, h.mac);
    expect(again).toMatchObject({ failed: [], host: 'stopped', hostStopped: true });
    expect(h.server.fake.get('sbsp-host').status).toBe('cold');
  });

  it('7: Lock deletes the host’s checkpoints even when it is stopped, checks they are gone, and reports one it could not delete', async () => {
    let refuse = true;
    const h = await bareHost((a) => failing(a, 'deleteCheckpoint', (name, id) => refuse && name === 'sbsp-host' && id === 'v2'));
    for (let i = 0; i < 2; i++) await h.admin.createCheckpoint('sbsp-host');
    await h.admin.stopSprite('sbsp-host', { cold: true });
    const first = await lockSpritesStack(h.dir, h.mac);
    expect(first!.failed.join('\n')).toMatch(/the host's checkpoint v2 \(.*\)/);
    expect(first!.failed.join('\n')).toMatch(/checkpoint\(s\) v2, still there: each holds a copy of the vault's disk and key/);
    expect(h.server.fake.get('sbsp-host').checkpoints.map((c) => c.id)).toEqual(['v2']);
    expect(h.server.fake.get('sbsp-host').status).toBe('cold'); // the delete woke it; the stop after it did not stay undone
    refuse = false;
    expect(await lockSpritesStack(h.dir, h.mac)).toMatchObject({ failed: [], hostStopped: true });
    expect(h.server.fake.get('sbsp-host').checkpoints).toEqual([]);
    expect(h.server.fake.get('sbsp-host').status).toBe('cold');
  });

  it('8: Lock and status act on a host Sprite that exists before deploy --workspaces ever ran', async () => {
    const h = await bareHost();
    await h.admin.createCheckpoint('sbsp-host');
    const problems = await statusOf(h.dir, h.server);
    expect(problems).toContain('Cloud workspaces on Sprites are not deployed yet (deploy --workspaces).');
    expect(problems.join('\n')).toMatch(/sbsp-host has 1 checkpoint\(s\)/);
    const lock = await lockSpritesStack(h.dir, h.mac);
    expect(lock).toMatchObject({ failed: [], host: 'stopped' });
    expect([h.server.fake.get('sbsp-host').status, h.server.fake.get('sbsp-host').checkpoints.length]).toEqual(['cold', 0]);
  });

  it('9: status never wakes a stopped host; the adapter’s reads answer 412 instead', async () => {
    const c = await cliOnSprites();
    await deploy(c.deps, { waitForApprovalMs: 0 });
    await c.admin.stopSprite('matt-host', { cold: true });
    const before = c.server.fake.get('matt-host').lastStartAt;
    const execs = c.execs.length;
    const s = await status(c.deps);
    expect(s.problems.join('\n')).toMatch(/The cloud host machine is stopped/);
    for (const read of [() => c.fly.getMachineEnv('matt-host'), () => c.fly.listSecrets('matt-host'), () => c.fly.exec('matt-host', 'matt-host', ['true'])]) await expect(read()).rejects.toMatchObject({ status: 412 });
    expect([c.server.fake.get('matt-host').status, c.server.fake.get('matt-host').lastStartAt, c.execs.length]).toEqual(['cold', before, execs]);
  });

  it('10: each command has its own org token: closing one leaves a concurrent one working, a failed revoke is reported, and a token another command left is audited', async () => {
    const server = await startFakeSprites();
    cleanup.push(() => server.close());
    const mint = async (d: string) => server.fake.orgToken(d);
    const api = (t: string) => new SpritesHttp(t, server.url);
    const [a, b] = await Promise.all([openOrgSession(mint, api, 'sideboard sbsp status'), openOrgSession(mint, api, 'sideboard sbsp status')]);
    expect(a.id).not.toBe(b.id);
    await a.close();
    await expect(a.api.listSprites()).rejects.toMatchObject({ status: 401 });
    await expect(b.api.listSprites()).resolves.toEqual([]); // the concurrent client still works
    const c = await openOrgSession(mint, (t) => failing(api(t), 'revokeToken', () => true), 'sideboard sbsp lock');
    await expect(c.close()).rejects.toThrow(/could not revoke the org token "sideboard sbsp lock #[0-9a-f]{12}"/);
    // Only sessions still open here are exempt (b's). c's revoke failed and the command let go of it, so it is listed
    // (second review, 5), as is one another command left.
    const left = 'sideboard sbsp lock #0123456789ab';
    server.fake.orgToken(left);
    const audit = await auditOrgTokens(b.api, new Set());
    expect(audit.unexpected.map((t) => t.description).sort()).toEqual([c.description, left].sort());
    expect(unexpectedTokenLine(audit.unexpected[0]!)).toMatch(/^A Sideboard command's Sprites org token .* is live/);
    await b.close();
  });

  it('11: the link grant is matched by service and id: a grant of another service with the same id is left alone', async () => {
    const h = await bareHost();
    await h.admin.createGrant({ id: 'sbsp-link', service: 'other', sourceLabels: ['x'], targetLabels: ['sprite.sprite:elsewhere'] });
    expect((await hostPosture(h.admin, 'sbsp')).join('\n')).toMatch(/The link grant sbsp-link is missing/);
    expect(await ensureLinkGrant(h.admin, 'sbsp')).toBe('created');
    expect((await h.admin.listGrants()).map((g) => `${g.service}/${g.id}:${g.targetLabels.join(',')}`).sort()).toEqual(['link/sbsp-link:sprite.sprite:sbsp-host', 'other/sbsp-link:sprite.sprite:elsewhere']);
  });

  it('second review 1: with a host this Mac did not create, destroy and Lock change nothing of the stack before checking it; Lock revokes only this Mac’s roots', async () => {
    const h = await bareHost();
    const ws = workspaceSpriteName('sbsp', '/repo/a', 'op1');
    await h.admin.createSprite({ name: ws });
    await ensureLinkGrant(h.admin, 'sbsp');
    // The host is replaced: same name, not the Sprite this Mac created.
    await h.admin.destroySprite('sbsp-host');
    // Created on the same tick of the fake's clock: only the platform's URL tells the two apart, as on Sprites.
    await h.admin.createSprite({ name: 'sbsp-host' });
    const description = 'sideboard sbsp stack root';
    const root = new SpritesHttp(await mintOrgToken(h.server.fake.flyLogin, ORG, description, h.server.url), h.server.url);
    const rootId = (await h.admin.listTokens()).find((t) => t.description === description)!.id;
    updateMacCloudState((st) => ({ ...st, stack: { ...(st.stack ?? {}), sprites: { ...((st.stack?.sprites as object) ?? {}), root: rootId } } }), h.dir);
    const untouched = async () => [h.server.fake.get(ws).status, (await h.admin.listGrants()).some((g) => g.id === 'sbsp-link')];
    await expect(destroySpritesStack(h.dir, h.mac)).rejects.toThrow(/sbsp-host is not the Sprite this Mac created .*Nothing was deleted/);
    expect(await untouched()).toEqual(['running', true]);
    await expect(root.listSprites()).resolves.toBeDefined(); // destroy revoked nothing either
    const lock = await lockSpritesStack(h.dir, h.mac);
    expect(lock).toMatchObject({ host: 'not-ours', linkCut: false, stopped: [] });
    expect(lock!.failed[0]).toMatch(/not the Sprite this Mac created: only this Mac's stack tokens were revoked/);
    expect(await untouched()).toEqual(['running', true]);
    expect(h.server.fake.get('sbsp-host').status).toBe('running');
    await expect(root.listSprites()).rejects.toMatchObject({ status: 401 }); // this Mac's own root, by id
  });

  it('second review 2: status and rotation never reach into a replacement host; the adapter refuses any guest access to it', async () => {
    const c = await cliOnSprites();
    await deploy(c.deps, { waitForApprovalMs: 0 });
    await c.admin.destroySprite('matt-host');
    // Created on the same tick of the fake's clock: only the platform's URL tells the two apart, as on Sprites.
    await c.admin.createSprite({ name: 'matt-host' });
    await c.admin.putService('matt-host', 'link', { argv: ['true'], endpoint: { port: 8791, protocol: 'tcp' }, description: 'Sideboard cloud host router: x (release=0.1.392 image=y)' });
    const execs = c.execs.length;
    const s = await status(c.deps);
    expect(s.machine).toBeNull();
    expect(s.problems.join('\n')).toMatch(/matt-host exists in org "sideboard-stack" on network "\(a Sprite this Mac did not create\)", not this stack's/);
    await expect(rotateVaultKey(c.deps)).rejects.toThrow(/No cloud host machine to rotate/);
    for (const call of [() => c.fly.setSecrets('matt-host', { X: 'y' }), () => c.fly.restartMachine('matt-host', 'matt-host'), () => c.fly.exec('matt-host', 'matt-host', ['true']), () => c.fly.getMachineEnv('matt-host')]) await expect(call()).rejects.toThrow(/not the Sprite this Mac created/);
    expect(await c.fly.listMachines('matt-host')).toEqual([]);
    expect([c.execs.length, c.server.fake.get('matt-host').disk.has(HOST_ENV_PATH)]).toEqual([execs, false]);
  });

  it('second review 4: a first deploy interrupted after the Sprite is created finishes on the next deploy', async () => {
    let interrupt = true;
    const c = await cliOnSprites((sp, argv) => (sp.name === 'matt-host' && interrupt && /echo env-ready/.test(argv.join(' ')) ? ((interrupt = false), { exitCode: 137, stdout: '', stderr: 'Killed' }) : null));
    await expect(deploy(c.deps, { waitForApprovalMs: 0 })).rejects.toThrow(/env tool could not be installed/);
    expect(c.server.fake.get('matt-host')).toBeDefined(); // created and recorded, not set up
    const again = await deploy(c.deps, { waitForApprovalMs: 0 });
    expect(again.approved).toBe(false);
    const host = c.server.fake.get('matt-host');
    expect([host.url, host.spendLimitCents]).toEqual([{ auth: 'sprite', privateAccess: 'admins' }, 2000]);
    expect(Object.keys((JSON.parse(host.disk.get(HOST_ENV_PATH)!) as { secrets: object }).secrets).sort()).toEqual([ENROLL_TOKEN_ENV, OWNER_SECRET_ENV, VAULT_KEY_ENV].sort());
  });

  it('second review 6: Lock keeps time for the host’s cold stop, and bounds the stop itself', async () => {
    const hang = (method: keyof SpritesApi, until: () => boolean) => (a: SpritesApi) =>
      new Proxy(a, {
        get(t, prop, r) {
          const v = Reflect.get(t, prop, r) as unknown;
          if (typeof v !== 'function') return v;
          const f = (v as (...x: unknown[]) => unknown).bind(t);
          return prop === method ? (...x: unknown[]) => (until() && x[0] === 'sbsp-host' ? new Promise(() => {}) : f(...x)) : f;
        },
      });
    // The checkpoint listing never answers: the reserve still stops the host.
    let h = await bareHost(hang('listCheckpoints', () => true));
    let t0 = Date.now();
    let lock = await lockSpritesStack(h.dir, h.mac, { hostBudgetMs: 900 });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(lock!.failed.join()).toMatch(/the host's checkpoints \(listing sbsp-host's checkpoints timed out\)/);
    expect(h.server.fake.get('sbsp-host').status).toBe('cold');
    // The stop itself never answers: Lock returns on time and says so.
    h = await bareHost(hang('stopSprite', () => true));
    t0 = Date.now();
    lock = await lockSpritesStack(h.dir, h.mac, { hostBudgetMs: 900 });
    expect(Date.now() - t0).toBeLessThan(3000);
    expect(lock).toMatchObject({ host: 'failed', hostStopped: false });
    expect(lock!.failed.join()).toMatch(/the host Sprite's cold stop \(sbsp-host's cold stop timed out\)/);
  });

  it('second review 7: idle_stop outside 1m–24h is refused when stack.toml is read, not quietly replaced', () => {
    const toml = (v: string) => formatStackConfig(defaultStackConfig({ name: 'sbsp', release: '0.9.1', org: 'personal', spritesOrg: ORG })).replace(/idle_stop\s*=\s*"15m"/, `idle_stop = "${v}"`);
    for (const bad of ['30s', '59s', '25h', '15', 'soon']) expect(() => parseStackConfig(toml(bad))).toThrow(/idle_stop must/);
    for (const ok of ['1m', '90s', '6m', '24h']) expect(parseStackConfig(toml(ok)).workspaces.idleStop).toBe(ok);
    expect(() => idleMs('30s')).toThrow(/between 1m and 24h/);
  });
});
