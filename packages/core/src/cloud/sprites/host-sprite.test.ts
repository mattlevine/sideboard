import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verdict } from '../testing/nft-eval.js';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { hostGuest } from '../testing/sprites-host-guest.js';
import { SPRITE_CA_ENV } from '../workspace/sprites-supervisor.js';
import { hostAccessDescription, hostBundleImage, orgSession, SpritesHostFly } from './host-fly.js';
import { ensureLinkGrant, SANDBOX_PROBE, sandboxProbe, hostEnvToolScript, hostLauncherScript, hostPosture, hostSetupScript, hostWrapperScript, HOST_ENV_PATH, HOST_UID, linkGrant } from './host-sprite.js';
import { bundleDigest } from './template-setup.js';
import { SpritesHttp } from './sprites-http.js';

/**
 * The cloud host as a Sprite (docs/system/self-hosted-cloud.md §21.24): its
 * scripts run or evaluated for real, its posture checks, and the adapter the
 * host's `deploy` drives, against the fake platform.
 */

const STACK = 'sbsp';
const HOST = `${STACK}-host`;
let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

describe('the host Sprite’s scripts (§21.24)', () => {
  it('the env tool merges a patch, deletes it, keeps the file 0400, and never prints a value (run for real) (SP check H-3, in-process half)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sbsp-envtool-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const file = join(dir, 'host-env.json');
    const tool = join(dir, 'env.cjs');
    writeFileSync(tool, hostEnvToolScript().replace(JSON.stringify(HOST_ENV_PATH), JSON.stringify(file)));
    const run = (...args: string[]) => execFileSync(process.execPath, [tool, ...args], { encoding: 'utf8' });
    const patch = (body: object) => {
      const p = `/tmp/sb-host-patch-${randomBytes(8).toString('hex')}.json`;
      writeFileSync(p, JSON.stringify(body), { mode: 0o600 });
      cleanup.push(() => rmSync(p, { force: true }));
      return p;
    };
    expect(JSON.parse(run('names'))).toEqual({ version: 0, names: [] });
    const p1 = patch({ secrets: { SIDEBOARD_CLOUD_VAULT_KEY: 'SBX_CANARY_vault', SIDEBOARD_CLOUD_OWNER_SECRET: 'SBX_CANARY_owner' }, env: { SIDEBOARD_CLOUD_LABEL: 'sbsp' } });
    expect(JSON.parse(run('apply', p1))).toEqual({ version: 1 });
    expect(existsSync(p1)).toBe(false); // the patch is gone as soon as it is read
    expect(statSync(file).mode & 0o777).toBe(0o400);
    expect(JSON.parse(run('apply', patch({ unset: ['SIDEBOARD_CLOUD_OWNER_SECRET'] })))).toEqual({ version: 2 });
    const names = run('names');
    expect(JSON.parse(names)).toEqual({ version: 2, names: ['SIDEBOARD_CLOUD_VAULT_KEY'] });
    expect(names + run('env')).not.toContain('SBX_CANARY');
    expect(JSON.parse(run('env'))).toEqual({ version: 2, env: { SIDEBOARD_CLOUD_LABEL: 'sbsp' } });
    expect(JSON.parse(readFileSync(file, 'utf8')).secrets).toEqual({ SIDEBOARD_CLOUD_VAULT_KEY: 'SBX_CANARY_vault' });
    // Only a patch it names by its own pattern: never an arbitrary file.
    expect(() => run('apply', file)).toThrow();
    expect(JSON.parse(run('names')).version).toBe(2);
  });

  it('the host uid reaches nothing behind the platform’s service proxy or control API, on every boot; the rest of its traffic is untouched (SP check H-3, in-process half)', () => {
    const script = hostWrapperScript();
    const body = script.slice(script.indexOf('<<EOF_NFT\n') + 10, script.indexOf('\nEOF_NFT'));
    const rules = body.replace(/\$\{DIAL:\+(.*)\}/, (_m, line: string) => line.replace('$DIAL', '44199'));
    const sbhost = (daddr: string, dport: number, more: object = {}) => verdict(rules, { uid: HOST_UID, daddr, dport, proto: 'tcp', ...more });
    // sprite.internal (suspend, checkpoint) and any service grant, by their original destination before the DNAT.
    expect(sbhost('127.0.0.1', 44199, { origDaddr: '198.18.0.2', origDport: 80 })).toBe('drop');
    expect(sbhost('198.18.0.7', 8791)).toBe('drop');
    expect(sbhost('127.0.0.1', 44199)).toBe('drop'); // the DNAT target straight
    expect(sbhost('fdaa::3', 53)).toBe('drop');
    // The relay, the edge, the Sprites API: allowed. Root (the wrapper) keeps the control socket's network.
    expect(sbhost('3.231.209.127', 443)).toBe('accept');
    expect(verdict(rules, { uid: 0, daddr: '127.0.0.1', dport: 44199, proto: 'tcp', origDaddr: '198.18.0.2', origDport: 80 })).toBe('accept');
    expect(script.indexOf('nft -f -')).toBeLessThan(script.indexOf('exec unshare --mount'));
    expect(script).toContain('chmod 0600 /.sprite/api.sock');
    expect(rules).not.toMatch(/\blog\b/); // the Sprite kernel has no nft log (phase 3)
  });

  it('the host and its children run where bubblewrap can mount a fresh /proc: a private mount namespace without the boot_id overmount, entered after the firewall (SP check H-6, in-process half)', () => {
    const w = hostWrapperScript();
    const last = w.trim().split('\n').at(-1)!;
    expect(last).toMatch(/^exec unshare --mount --propagation private -- sh -c 'umount \/proc\/sys\/kernel\/random\/boot_id 2>\/dev\/null; exec "\$@"' sideboard-host \/usr\/local\/bin\/node /);
    expect(w.indexOf('nft -f -')).toBeLessThan(w.indexOf('unshare --mount'));
    const setup = hostSetupScript({ path: '/tmp/sideboard-cloud-host.tgz', sha256: bundleDigest(Buffer.from('b')) });
    expect(setup).toContain('apt-get install -y -q --no-install-recommends bubblewrap');
    expect(setup).toContain('for tool in bwrap setpriv unshare;');
    // Fails closed before host-ready unless sbhost can start a sandbox with its own user, pid and proc, in that namespace.
    const probe = setup.indexOf(SANDBOX_PROBE);
    expect(probe).toBeGreaterThan(0);
    expect(probe).toBeLessThan(setup.indexOf('echo host-ready'));
    expect(SANDBOX_PROBE).toMatch(/^unshare --mount .* setpriv --reuid=10020 .* bwrap --unshare-user --unshare-pid .* --proc \/proc /);
  });

  it('a child uid (S3b’s connector) is created without a login, firewalled like sbhost, and must pass the sandbox probe; reserved names and numbers are refused (SP check H-6, in-process half)', () => {
    const child = [{ name: 'connector', uid: HOST_UID + 1 }];
    const setup = hostSetupScript({ path: '/tmp/sideboard-cloud-host.tgz', sha256: bundleDigest(Buffer.from('b')) }, child);
    expect(setup).toContain(`useradd --system --uid ${HOST_UID + 1} --gid connector --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin connector`);
    const probe = setup.indexOf(sandboxProbe(HOST_UID + 1));
    expect(probe).toBeGreaterThan(setup.indexOf(SANDBOX_PROBE));
    expect(probe).toBeLessThan(setup.indexOf('echo host-ready'));
    const w = hostWrapperScript(child);
    const rules = w.slice(w.indexOf('<<EOF_NFT\n') + 10, w.indexOf('\nEOF_NFT')).replace(/\$\{DIAL:\+(.*)\}/, (_m, line: string) => line.replace('$DIAL', '44199'));
    for (const uid of [HOST_UID, HOST_UID + 1]) expect(verdict(rules, { uid, daddr: '127.0.0.1', dport: 44199, proto: 'tcp', origDaddr: '198.18.0.2', origDport: 80 })).toBe('drop');
    expect(verdict(rules, { uid: HOST_UID + 1, daddr: '3.231.209.127', dport: 443, proto: 'tcp' })).toBe('accept'); // the edge tunnel dials out
    // With no child listed, nothing changes for sbhost.
    expect(hostWrapperScript([])).toBe(hostWrapperScript());
    for (const bad of [[{ name: 'sprite', uid: HOST_UID + 1 }], [{ name: 'connector', uid: 0 }], [{ name: 'connector', uid: 10002 }], [{ name: 'a', uid: HOST_UID + 1 }, { name: 'b', uid: HOST_UID + 1 }]]) {
      expect(() => hostSetupScript({ path: '/tmp/x.tgz', sha256: bundleDigest(Buffer.from('b')) }, bad)).toThrow(/reserved|must be in|twice|invalid/);
    }
  });

  it('the launcher drops to sbhost with no groups and no new privileges, and passes the platform CA paths sudo dropped, only those that exist (SP check H-3, in-process half)', () => {
    const l = hostLauncherScript();
    expect(l).toContain("'--reuid=sbhost', '--regid=sbhost', '--clear-groups', '--no-new-privs'");
    for (const [k, v] of Object.entries(SPRITE_CA_ENV)) expect(l).toContain(`"${k}":"${v}"`);
    expect(l).toContain('.filter(([, p]) => fs.existsSync(p))'); // the host Sprite has no egress proxy, so no CA file (run 2)
    expect(l).not.toMatch(/uid: 0|spawn\('\/usr\/local\/bin\/node'/); // never the host as root
  });

  it('the setup checks the bundle’s pinned digest first, makes sbhost (never the sudo user), and carries no credential', () => {
    const digest = bundleDigest(Buffer.from('host bundle'));
    const script = hostSetupScript({ path: '/tmp/sideboard-cloud-host.tgz', sha256: digest });
    expect(script.split('\n')[2]).toBe(`echo "${digest}  /tmp/sideboard-cloud-host.tgz" | sha256sum -c - >/dev/null`);
    expect(script).toContain(`useradd --system --uid ${HOST_UID} --gid sbhost`);
    expect(script).toContain('chown sbhost:sbhost /data && chmod 0700 /data');
    expect(script).toMatch(/chmod 0700 \/etc\/sideboard/);
    expect(script).not.toMatch(/fm2_|FlyV1|sbm_|SIDEBOARD_CLOUD_VAULT_KEY=/);
    expect(() => hostSetupScript({ path: '/tmp/x.tgz', sha256: 'unpinned' })).toThrow(/pinned/);
  });
});

async function platform() {
  const server: FakeSpritesServer = await startFakeSprites();
  cleanup.push(() => server.close());
  server.fake.onExec(hostGuest());
  const admin = new SpritesHttp(server.fake.orgToken(), server.url);
  const bundle = Buffer.from('host bundle');
  const fly = new SpritesHostFly({ stack: STACK, flyOrg: 'personal', spendLimitCents: 2000, admin: async () => orgSession(server.fake.orgToken(hostAccessDescription(STACK)), (t) => new SpritesHttp(t, server.url), hostAccessDescription(STACK)), hostBundle: async () => bundle });
  const spec = (image: string) => ({ name: HOST, region: 'iad', image, env: { SIDEBOARD_CLOUD_LABEL: STACK }, guest: { cpuKind: 'shared' as const, cpus: 1, memoryMb: 256 }, mount: { volume: 'host_data', path: '/data' }, metadata: { 'sideboard-stack': STACK, 'sideboard-role': 'host', 'sideboard-release': '0.9.1' }, services: [] as [], restart: 'always' as const });
  return { server, admin, bundle, fly, spec };
}

describe('the host Sprite through the host’s deploy calls (§21.24, fake sprites)', () => {
  it('creates it never-idle, private, unlabelled and spend-capped; installs only the bundle the release pins (T10)', async () => {
    const p = await platform();
    await p.fly.createApp({ name: HOST, org: 'personal', network: `${STACK}-cloud` });
    const s = p.server.fake.get(HOST);
    expect(s.config).toMatchObject({ autoIdle: false, maxRamGb: 2, maxCpus: 2 });
    expect([s.url, s.labels, s.spendLimitCents]).toEqual([{ auth: 'sprite', privateAccess: 'admins' }, [], 2000]);
    // Another bundle than the pinned image: refused before anything is uploaded or run.
    await expect(p.fly.createMachine(HOST, p.spec(hostBundleImage(Buffer.from('another bundle'))))).rejects.toThrow(/not the pinned/);
    expect(p.server.fake.writes.filter((w) => w.sprite === HOST)).toEqual([]);
    expect(await p.fly.listMachines(HOST)).toEqual([]);
    const m = await p.fly.createMachine(HOST, p.spec(hostBundleImage(p.bundle)));
    expect((await p.fly.listMachines(HOST)).map((x) => [x.id, x.state, x.image, x.metadata['sideboard-release']])).toEqual([[HOST, 'started', m.image, '0.9.1']]);
    expect(await p.fly.listIps(HOST)).toEqual([]); // no route at all
  });

  it('secrets go only Mac → Sprite: the env file has them, no service env or API answer does, and the patch is gone', async () => {
    const p = await platform();
    await p.fly.createApp({ name: HOST, org: 'personal', network: `${STACK}-cloud` });
    await p.fly.createMachine(HOST, p.spec(hostBundleImage(p.bundle)));
    const v = await p.fly.setSecrets(HOST, { SIDEBOARD_CLOUD_VAULT_KEY: 'SBX_CANARY_vault' });
    expect(await p.fly.listSecrets(HOST)).toEqual(['SIDEBOARD_CLOUD_VAULT_KEY']);
    expect(await p.fly.unsetSecrets(HOST, ['SIDEBOARD_CLOUD_VAULT_KEY'])).toBe(v + 1);
    await p.fly.setSecrets(HOST, { SIDEBOARD_CLOUD_VAULT_KEY: 'SBX_CANARY_vault2' });
    expect(JSON.parse(p.server.fake.get(HOST).disk.get(HOST_ENV_PATH)!).secrets).toEqual({ SIDEBOARD_CLOUD_VAULT_KEY: 'SBX_CANARY_vault2' });
    expect([...p.server.fake.get(HOST).disk.keys()].filter((k) => k.startsWith('/tmp/sb-host-patch-'))).toEqual([]);
    const services = JSON.stringify(await fetch(`${p.server.url}/v1/sprites/${HOST}/services`, { headers: { authorization: `Bearer ${p.server.fake.orgToken()}` } }).then((r) => r.json()));
    expect(services).not.toContain('SBX_CANARY');
    expect(await p.fly.getMachineEnv(HOST)).toEqual({ SIDEBOARD_CLOUD_LABEL: STACK });
    await p.fly.close();
    // The adapter's org token is revoked when the command ends.
    expect((await p.admin.listTokens()).filter((t) => t.description === hostAccessDescription(STACK) && !t.revoked)).toEqual([]);
  });

  it('deleteApp takes the link grant and the Sprite, its checkpoints with it', async () => {
    const p = await platform();
    await p.fly.createApp({ name: HOST, org: 'personal', network: `${STACK}-cloud` });
    await p.fly.createMachine(HOST, p.spec(hostBundleImage(p.bundle)));
    await ensureLinkGrant(p.admin, STACK);
    await p.admin.createCheckpoint(HOST);
    await p.fly.deleteApp(HOST);
    expect(p.server.fake.sprites.has(HOST)).toBe(false);
    expect(p.server.fake.plane.grants.size).toBe(0);
    expect(await p.fly.getApp(HOST)).toBeNull();
    await p.fly.deleteApp(HOST); // again: nothing left is not an error
  });
});

describe('idle with a held link (§21.24, fake sprites, as measured)', () => {
  it('an open link keeps the workspace awake past the platform’s idle sleep; the host never sleeps; closing the link lets the workspace sleep (SP check H-2, fake sprites)', async () => {
    const p = await platform();
    await p.fly.createApp({ name: HOST, org: 'personal', network: `${STACK}-cloud` });
    await p.fly.createMachine(HOST, p.spec(hostBundleImage(p.bundle)));
    await ensureLinkGrant(p.admin, STACK);
    await p.admin.createSprite({ name: `${STACK}-ws-w-a`, labels: [`${STACK}-all`], config: { autoIdle: 'warm' } });
    const link = p.server.fake.plane.openLink(`${STACK}-ws-w-a`, HOST, 'link')!;
    p.server.fake.tick(10 * 60_000);
    expect([p.server.fake.get(`${STACK}-ws-w-a`).status, p.server.fake.get(HOST).status]).toEqual(['running', 'running']);
    p.server.fake.plane.closeLink(link);
    p.server.fake.tick(31_000);
    expect([p.server.fake.get(`${STACK}-ws-w-a`).status, p.server.fake.get(HOST).status]).toEqual(['warm', 'running']);
  });
});

describe('status on the host Sprite (§21.24, fake sprites)', () => {
  it('is clean as deploy leaves it, and names each way the vault or the host could be exposed (SP check H-1, fake sprites)', async () => {
    const p = await platform();
    await p.fly.createApp({ name: HOST, org: 'personal', network: `${STACK}-cloud` });
    await p.fly.createMachine(HOST, p.spec(hostBundleImage(p.bundle)));
    expect(await hostPosture(p.admin, STACK)).toEqual([expect.stringMatching(/link grant sbsp-link is missing/)]);
    await ensureLinkGrant(p.admin, STACK);
    expect(await hostPosture(p.admin, STACK)).toEqual([]);
    const s = p.server.fake.get(HOST);
    const flagged = async () => (await hostPosture(p.admin, STACK)).join('\n');
    await p.admin.createCheckpoint(HOST);
    expect(await flagged()).toMatch(/1 checkpoint\(s\) \(v1\).*vault/);
    s.checkpoints = [];
    s.config.autoIdle = 'suspend';
    expect(await flagged()).toMatch(/would sleep when idle.*suspend image/);
    s.config.autoIdle = false;
    s.url = { auth: 'public', privateAccess: 'admins' };
    expect(await flagged()).toMatch(/URL is public\/admins/);
    s.url = { auth: 'sprite', privateAccess: 'admins' };
    s.labels = [`${STACK}-all`];
    expect(await flagged()).toMatch(/carries labels \(sbsp-all\)/);
    s.labels = [];
    await p.admin.putService(HOST, 'shell', { argv: ['sh'], endpoint: { port: 2222, protocol: 'tcp' } });
    expect(await flagged()).toMatch(/services Sideboard did not define: shell/);
    s.services.delete('shell');
    // T15: any other grant naming the host, such as exec into it.
    await p.admin.createGrant({ id: 'mine', service: 'sprite.exec', sourceLabels: ['x'], targetLabels: [`sprite.sprite:${HOST}`] });
    expect(await flagged()).toMatch(/Grant mine \(sprite.exec\) names the cloud host/);
    await p.admin.deleteGrant('sprite.exec', 'mine');
    // The link grant with other labels is flagged, and deploy puts it back.
    const g = linkGrant(STACK);
    await p.admin.deleteGrant(g.service, g.id);
    await p.admin.createGrant({ ...g, sourceLabels: ['anyone'] });
    expect(await flagged()).toMatch(/admits anyone/);
    expect(await ensureLinkGrant(p.admin, STACK)).toBe('replaced');
    expect(await hostPosture(p.admin, STACK)).toEqual([]);
  });

  it('a restricted token cannot create a grant or label a Sprite into the host’s reach (measured 403s, fake sprites)', async () => {
    const p = await platform();
    const child = await p.admin.mintToken({ description: 'host-shaped', ttl: 3600, namePrefix: `${STACK}-ws-`, sprites: { '*': ['read', 'exec', 'services', 'update'] } });
    const restricted = new SpritesHttp(child.token, p.server.url);
    await expect(restricted.createGrant({ id: 'x', service: 'sprite.exec', sourceLabels: ['a'], targetLabels: [`sprite.sprite:${HOST}`] })).rejects.toMatchObject({ status: 403 });
    await expect(restricted.listGrants()).rejects.toMatchObject({ status: 403 });
    await expect(restricted.createGrant({ id: '', service: 'link', sourceLabels: [], targetLabels: [] })).rejects.toMatchObject({ status: 403 });
    await expect(p.admin.createGrant({ id: '', service: 'link', sourceLabels: [], targetLabels: [] })).rejects.toMatchObject({ status: 400 }); // invalid_id, measured
  });
});
