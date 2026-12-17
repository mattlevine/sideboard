import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { verdict } from '../testing/nft-eval.js';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { hostGuest } from '../testing/sprites-host-guest.js';
import { SPRITE_CA_ENV } from '../workspace/sprites-supervisor.js';
import { hostAccessDescription, hostBundleImage, orgSession, SpritesHostFly } from './host-fly.js';
import { CONNECTOR_LAUNCH, CONNECTOR_SUDOERS, CONNECTOR_SUDOERS_PATH, CONNECTOR_UID, ensureLinkGrant, hostEnvToolScript, hostLauncherScript, hostPosture, hostSetupScript, hostWrapperScript, HOST_ENV_PATH, HOST_UID, linkGrant } from './host-sprite.js';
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

/**
 * The wrapper as a shell runs it (a regex standing in for the shell once hid a broken expansion): `nft` is a stub
 * that reports the platform's DNAT port and records the ruleset it is given; the socket, resolv.conf and the final
 * exec point into a temp dir. Returns the ruleset nft received and what ran after it.
 */
function runWrapper(): { ruleset: string; ran: string; sockMode: string; resolv: { link: boolean; body: string } } {
  const dir = mkdtempSync(join(tmpdir(), 'sbsp-wrapper-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'nft'), `#!/bin/sh\nif [ "$1" = list ]; then echo '  chain output { type nat hook output priority -100; ip daddr 198.18.0.0/15 dnat to 127.0.0.1:44199 }'; else cat > ${join(dir, 'ruleset')}; fi\n`, { mode: 0o755 });
  mkdirSync(join(dir, 'sprite'));
  writeFileSync(join(dir, 'sprite', 'api.sock'), '', { mode: 0o666 });
  mkdirSync(join(dir, 'flyrun'));
  writeFileSync(join(dir, 'flyrun', 'resolv.conf'), 'nameserver 127.0.0.1\n');
  symlinkSync(join(dir, 'flyrun', 'resolv.conf'), join(dir, 'resolv.conf'));
  const script = hostWrapperScript()
    .replaceAll('/.sprite/api.sock', join(dir, 'sprite', 'api.sock'))
    .replaceAll('/.fly/run/resolv.conf', join(dir, 'flyrun', 'resolv.conf'))
    .replaceAll('/etc/resolv.conf', join(dir, 'resolv.conf'))
    .replace(/^exec \/usr\/local\/bin\/node .*$/m, `echo EXEC > ${join(dir, 'ran')}`);
  writeFileSync(join(dir, 'wrapper.sh'), script);
  execFileSync('/bin/sh', [join(dir, 'wrapper.sh')], { env: { PATH: `${bin}:/usr/bin:/bin` } });
  return {
    ruleset: readFileSync(join(dir, 'ruleset'), 'utf8'),
    ran: existsSync(join(dir, 'ran')) ? readFileSync(join(dir, 'ran'), 'utf8').trim() : '',
    sockMode: (statSync(join(dir, 'sprite', 'api.sock')).mode & 0o777).toString(8),
    resolv: { link: lstatSync(join(dir, 'resolv.conf')).isSymbolicLink(), body: readFileSync(join(dir, 'resolv.conf'), 'utf8') },
  };
}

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

  it('the host uid reaches nothing behind the platform’s service proxy or control API, on every boot; the rest of its traffic is untouched; run by a real shell (SP check H-3, in-process half)', () => {
    const w = runWrapper();
    const host = (daddr: string, dport: number, more: object = {}) => verdict(w.ruleset, { uid: HOST_UID, daddr, dport, proto: 'tcp', ...more });
    // sprite.internal (suspend, checkpoint) and any service grant, by their original destination before the DNAT.
    expect(host('127.0.0.1', 44199, { origDaddr: '198.18.0.2', origDport: 80 })).toBe('drop');
    expect(host('198.18.0.7', 8791)).toBe('drop');
    expect(host('127.0.0.1', 44199)).toBe('drop'); // the DNAT target straight, through the line built from the stub's port
    expect(host('fdaa::3', 53)).toBe('drop');
    // The relay, the edge, the Sprites API: allowed. Root (the wrapper) keeps the control socket's network.
    expect(host('3.231.209.127', 443)).toBe('accept');
    expect(verdict(w.ruleset, { uid: 0, daddr: '127.0.0.1', dport: 44199, proto: 'tcp', origDaddr: '198.18.0.2', origDport: 80 })).toBe('accept');
    // Everything after the firewall ran: the socket closed to all but root, then the host.
    expect(w.sockMode).toBe('600');
    expect(w.ran).toBe('EXEC');
    expect(w.ruleset).not.toMatch(/\blog\b/); // the Sprite kernel has no nft log (phase 3)
  });

  it('the connector’s uid is firewalled like the host’s, and /etc/resolv.conf becomes a regular file before the host starts (S3b); run by a real shell (SP check H-6, in-process half)', () => {
    const w = runWrapper();
    for (const uid of [HOST_UID, CONNECTOR_UID]) {
      expect(verdict(w.ruleset, { uid, daddr: '127.0.0.1', dport: 44199, proto: 'tcp', origDaddr: '198.18.0.2', origDport: 80 })).toBe('drop');
      expect(verdict(w.ruleset, { uid, daddr: '127.0.0.1', dport: 44199, proto: 'tcp' })).toBe('drop');
      expect(verdict(w.ruleset, { uid, daddr: '3.231.209.127', dport: 443, proto: 'tcp' })).toBe('accept'); // relay, ACME, the edge tunnel
      expect(verdict(w.ruleset, { uid, daddr: '127.0.0.1', dport: 53, proto: 'udp' })).toBe('accept'); // the platform resolver
    }
    // The platform's link into /.fly/run (which the connector's launcher hides) is replaced by a copy, before the exec.
    expect(w.resolv).toEqual({ link: false, body: 'nameserver 127.0.0.1\n' });
    expect(w.ran).toBe('EXEC');
  });

  it('the setup gives S3b what the host image does: the original sudo, setuid; sideboard 10001 and connector 10004 with no other groups; the launcher and its exact sudoers rule, checked, only from a bundle that has them (SP check H-6, in-process half)', () => {
    const setup = hostSetupScript({ path: '/tmp/sideboard-cloud-host.tgz', sha256: bundleDigest(Buffer.from('b')) });
    expect(setup).toContain('update-alternatives --set sudo "$SUDO_WS"');
    expect(setup).toContain("grep -q '^Sudo version 1\\.'");
    expect(setup).toContain('[ -u "$(readlink -f /usr/bin/sudo)" ]');
    expect(setup).toContain(`for spec in sideboard:${HOST_UID}:/data connector:${CONNECTOR_UID}:/nonexistent; do`);
    expect(setup).toContain('= "$uid:$uid:$uid" ] ||'); // uid:gid:groups, nothing else
    for (const t of ['setpriv', 'unshare', 'nsenter', 'mount', 'umount', 'mknod', 'awk', 'visudo']) expect(setup).toMatch(new RegExp(`for tool in [^;]*\\b${t}\\b`));
    expect(CONNECTOR_SUDOERS).toEqual([
      'Defaults!/usr/local/bin/sideboard-connector-launch closefrom_override',
      'Defaults!/usr/local/bin/sideboard-connector-launch !requiretty',
      'sideboard ALL=(root) NOPASSWD: /usr/local/bin/sideboard-connector-launch ""',
    ]);
    // Installed only from a bundle that carries the launcher and the child; checked by visudo before it replaces anything.
    const block = setup.slice(setup.indexOf('if [ -f /app/connector-launch.sh ]'), setup.indexOf('fi\n', setup.indexOf('if [ -f /app/connector-launch.sh ]')));
    expect(block).toContain('test -f /app/dist/connector-child.cjs ||');
    expect(block).toContain(`install -o root -g root -m 0755 /app/connector-launch.sh ${CONNECTOR_LAUNCH}`);
    expect(block.indexOf('visudo -cf')).toBeLessThan(block.indexOf(`mv -f ${CONNECTOR_SUDOERS_PATH}.new ${CONNECTOR_SUDOERS_PATH}`));
    expect(block).toContain('chmod 0440');
    expect(block).toContain(`rm -f ${CONNECTOR_LAUNCH} ${CONNECTOR_SUDOERS_PATH}`); // a bundle without them leaves neither
    expect(setup.indexOf(block)).toBeLessThan(setup.indexOf('echo host-ready'));
    expect(setup).not.toMatch(/bwrap|bubblewrap/); // S3b runs as root through sudo: no user namespaces
  });

  it('the setup’s sudoers rule parses with the real visudo (the original sudo’s; on stdin, so a test file’s owner does not matter)', () => {
    // Only the original sudo's visudo: the host Sprite selects it (§21.24b). Some CI runners ship sudo-rs's, which
    // cannot read stdin and is what the setup replaces; macOS and Debian have the original.
    const visudo = ['/usr/sbin/visudo', '/usr/bin/visudo'].find((p) => existsSync(p) && /^visudo version 1\./.test(spawnSync(p, ['-V'], { encoding: 'utf8' }).stdout ?? ''));
    if (!visudo) return;
    const r = spawnSync(visudo, ['-cf', '-'], { input: `${CONNECTOR_SUDOERS.join('\n')}\n`, encoding: 'utf8' });
    expect(`${r.status} ${r.stdout}${r.stderr}`.trim()).toBe('0 stdin: parsed OK');
  });

  it('the launcher drops to sideboard with no groups, without no_new_privs (S3b’s launcher is reached through setuid sudo), and passes the platform CA paths sudo dropped, only those that exist (SP check H-3, in-process half)', () => {
    const l = hostLauncherScript();
    expect(l).toContain("'--reuid=sideboard', '--regid=sideboard', '--clear-groups', '--',");
    expect(l).not.toContain('no-new-privs');
    expect(l).toContain('"/app/dist/index.js"'); // the image's path, which S3b's launcher names
    for (const [k, v] of Object.entries(SPRITE_CA_ENV)) expect(l).toContain(`"${k}":"${v}"`);
    expect(l).toContain('.filter(([, p]) => fs.existsSync(p))'); // the host Sprite has no egress proxy, so no CA file (run 2)
    expect(l).not.toMatch(/uid: 0|spawn\('\/usr\/local\/bin\/node'/); // never the host as root
  });

  it('the setup checks the bundle’s pinned digest first, makes sideboard (never the sudo user), and carries no credential', () => {
    const digest = bundleDigest(Buffer.from('host bundle'));
    const script = hostSetupScript({ path: '/tmp/sideboard-cloud-host.tgz', sha256: digest });
    expect(script.split('\n')[2]).toBe(`echo "${digest}  /tmp/sideboard-cloud-host.tgz" | sha256sum -c - >/dev/null`);
    expect(script).toContain('useradd --system --uid "$uid" --gid "$name" --no-create-home --home-dir "$home" --shell /usr/sbin/nologin "$name"');
    expect(script).toContain('chown sideboard:sideboard /data && chmod 0700 /data');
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
