import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { REMOTE_CLOUD_PATH } from '../../relay/cloud-http.js';
import { deploy, VAULT_KEY_ENV, type CloudCliDeps } from '../cli/deploy.js';
import { upgrade } from '../cli/upgrade.js';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { stackConfigPath } from '../stack-config.js';
import { cliOnSprites } from '../testing/host-review-harness.js';
import { APP_MARK } from '../testing/sprites-host-guest.js';
import { HOST_ENV_PATH, hostRevertScript, hostSwitchScript } from './host-sprite.js';
import { hostBundleImage } from './host-fly.js';
import { HOST_LINK_SERVICE, templateName } from './naming.js';
import { bundleDigest } from './template-setup.js';
import type { ExecHandler } from '../testing/fake-sprites.js';

/**
 * `sideboard cloud upgrade` on a host that is a Sprite (docs/system/self-hosted-cloud.md §9.3): the CLI through
 * `SpritesHostFly` on the fake Sprites platform. The fake runs no host, so the relay's answer about it is made
 * from whether the Sprite's `link` service is up.
 */

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});
const track = (fn: () => Promise<void> | void) => void cleanups.push(fn);

const HOST = 'matt-host';
const NEW = '0.1.393';
const NEW_BUNDLE = Buffer.from('host bundle of the new release');
const BAD_BUNDLE = Buffer.from('host bundle that crashes');

/** The workspace template's guest: the bundle assembles and its setup script passes (tested on its own elsewhere). */
const templateGuest: ExecHandler = (s, argv) => (s.name.startsWith('matt-ws') && argv[0] === 'sh' ? { exitCode: 0, stdout: 'template-ready\n', stderr: '' } : null);

/** A host on 0.1.392 with cloud workspaces, approved by this Mac. */
async function approved() {
  /** Set to make the host's setup scripts fail, as a full disk would. */
  const fault = { setup: false, turn: false, turnOnBuild: false };
  const c = await cliOnSprites(track, (s, argv, user) => {
    if (fault.setup && s.name === HOST && argv[0] === 'sh' && argv.length === 2) return { exitCode: 1, stdout: '', stderr: 'disk full' };
    if (fault.turn && s.name === HOST && argv[1] === '-e') return { exitCode: 0, stdout: JSON.stringify([{ title: 'Fix login', turns: 1, creating: false }]), stderr: '' };
    if (fault.turnOnBuild && s.name.startsWith('matt-ws') && argv[0] === 'sh') fault.turn = true;
    return templateGuest(s, argv, user);
  });
  const sprite = () => c.server.fake.sprites.get(HOST)!;
  const link = () => sprite().services.get(HOST_LINK_SERVICE)!;
  const realFetch = c.deps.relay.fetchImpl ?? fetch;
  const deps: CloudCliDeps = {
    ...c.deps,
    startWaitS: 1,
    relay: {
      ...c.deps.relay,
      fetchImpl: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (!String(input).endsWith(REMOTE_CLOUD_PATH) || init?.method === 'POST') return realFetch(input, init);
        const deviceId = readMacCloudState(c.dir).relay?.deviceId;
        return Response.json({ ok: true, hosts: deviceId ? [{ deviceId, online: Boolean(sprite().services.get(HOST_LINK_SERVICE)?.running), ownerBound: Boolean(readMacCloudState(c.dir).ownerBound) }] : [] });
      }) as typeof fetch,
    },
  };
  await deploy(deps, { waitForApprovalMs: 0, workspaces: true });
  updateMacCloudState((s) => ({ ...s, ownerBound: { relayAckAt: 1 } as never, approvedAt: 1 }), c.dir);
  // Past the approval: this run takes the owner secret off the host and makes the workspace template.
  await deploy(deps, { waitForApprovalMs: 0, workspaces: true });
  if (!(readMacCloudState(c.dir).stack?.sprites as { root?: string } | undefined)?.root) throw new Error('setup: no workspaces');
  return { ...c, deps, sprite, link, fault };
}

const env = (c: Awaited<ReturnType<typeof approved>>) => JSON.parse(c.sprite().disk.get(HOST_ENV_PATH)!) as { env: Record<string, string>; secrets: Record<string, string> };
const installed = (c: Awaited<ReturnType<typeof approved>>) => c.sprite().disk.get(`/app${APP_MARK}`);
const releaseInToml = (dir: string) => /^release\s*=\s*"([^"]+)"/m.exec(readFileSync(stackConfigPath(dir), 'utf8'))![1];

const stackRoots = (c: Awaited<ReturnType<typeof approved>>) => [...c.server.fake.tokens.values()].filter((t) => t.description.startsWith('sideboard matt stack root'));
const liveRoots = (c: Awaited<ReturnType<typeof approved>>) => stackRoots(c).filter((t) => !t.revoked);
const sprites = (c: Awaited<ReturnType<typeof approved>>) => readMacCloudState(c.dir).stack!.sprites as { root?: string; template?: string; pendingRevoke?: string[]; cutoverRoots?: string[] };
const restartsOf = (c: Awaited<ReturnType<typeof approved>>) => c.server.fake.calls.filter((x) => x.op.includes(`/services/${HOST_LINK_SERVICE}`) && !x.op.startsWith('GET ')).length;

describe('sideboard cloud upgrade on a Sprite host', () => {
  it('a turn started while the workspace template is built is not restarted over', async () => {
    const c = await approved();
    c.host.bundle = NEW_BUNDLE;
    c.fault.turnOnBuild = true;
    let afterSwitch = -1;
    const switchHost = c.fly.switchHost.bind(c.fly);
    c.fly.switchHost = async (...args) => {
      const out = await switchHost(...args);
      afterSwitch = restartsOf(c);
      return out;
    };
    await expect(upgrade(c.deps, { release: NEW })).rejects.toThrow(/1 cloud turn is running[\s\S]*the cloud host already runs 0\.1\.393/);
    expect(restartsOf(c)).toBe(afterSwitch);
    expect(env(c).secrets.SIDEBOARD_CLOUD_SPRITES).toContain('0.1.392');
    expect(liveRoots(c).map((t) => t.id)).toEqual([sprites(c).root]);
    expect(sprites(c).cutoverRoots ?? []).toEqual([]);
    c.fault.turn = c.fault.turnOnBuild = false;
    expect(await upgrade(c.deps, { release: NEW })).toMatchObject({ host: 'current' });
    expect(sprites(c).template).toBe(templateName('matt', NEW));
    expect(env(c).secrets.SIDEBOARD_CLOUD_SPRITES).toContain('0.1.393');
  }, 60_000);

  it('runs cut off right after minting a stack root do not block the next one or leave live tokens', async () => {
    const c = await approved();
    c.host.bundle = NEW_BUNDLE;
    const real = c.deps.sprites!;
    c.deps.sprites = {
      ...real,
      mintOrgToken: async (...args) => {
        await real.mintOrgToken(...args);
        throw new Error('interrupted');
      },
    };
    for (let i = 0; i < 3; i++) await expect(upgrade(c.deps, { release: NEW })).rejects.toThrow('interrupted');
    expect(liveRoots(c)).toHaveLength(4);
    c.deps.sprites = real;
    expect(await upgrade(c.deps, { release: NEW })).toMatchObject({ workspaces: true });
    expect(c.stack.out).toContain('Revoking 3 stack root tokens an interrupted run left behind.');
    expect(liveRoots(c).map((t) => t.id)).toEqual([sprites(c).root]);
    expect(sprites(c).pendingRevoke).toEqual([]);
  }, 60_000);

  it('a root a cut-off cutover may have left on the host is kept until another replaces it', async () => {
    const c = await approved();
    c.server.fake.orgToken('sideboard matt stack root 00000000');
    const left = stackRoots(c).at(-1)!;
    updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), sprites: { ...(s.stack!.sprites as object), cutoverRoots: [left.id] } } }), c.dir);
    c.host.bundle = NEW_BUNDLE;
    await upgrade(c.deps, { release: NEW });
    expect(c.stack.out.join('\n')).not.toContain('an interrupted run left behind');
    expect(liveRoots(c).map((t) => t.id)).toEqual([sprites(c).root]);
    expect(sprites(c).cutoverRoots).toEqual([]);
  }, 60_000);

  it('a host that stays down after the workspace restart gets its old settings and code back', async () => {
    const c = await approved();
    c.host.bundle = NEW_BUNDLE;
    c.server.fake.plane.startFails = () => installed(c) === bundleDigest(NEW_BUNDLE) && env(c).secrets.SIDEBOARD_CLOUD_SPRITES!.includes('0.1.393');
    await expect(upgrade(c.deps, { release: NEW })).rejects.toThrow(/did not come up on 0\.1\.393[\s\S]*back on 0\.1\.392 and running\. New cloud workspaces use 0\.1\.392 again\./);
    expect(c.link().running).toBe(true);
    expect(installed(c)).toBe(bundleDigest(Buffer.from('host bundle')));
    expect(sprites(c).template).toBe(templateName('matt', '0.1.392'));
    expect(releaseInToml(c.dir)).toBe('0.1.392');
    expect(readMacCloudState(c.dir).stack!.upgrade).toBeUndefined();
    expect(liveRoots(c).map((t) => t.id)).toEqual([sprites(c).root]);
    c.server.fake.plane.startFails = () => false;
    expect(await upgrade(c.deps, { release: NEW })).toMatchObject({ host: 'upgraded' });
    expect(sprites(c).template).toBe(templateName('matt', NEW));
  }, 90_000);

  it('says to run upgrade, and that the old settings are back, when only the restart during their restore failed', async () => {
    const c = await approved();
    c.host.bundle = NEW_BUNDLE;
    let broken = false;
    // Once the new release's workspace settings broke it, the new code does not start with any settings.
    c.server.fake.plane.startFails = () => {
      broken ||= installed(c) === bundleDigest(NEW_BUNDLE) && env(c).secrets.SIDEBOARD_CLOUD_SPRITES!.includes('0.1.393');
      return broken && installed(c) === bundleDigest(NEW_BUNDLE);
    };
    await expect(upgrade(c.deps, { release: NEW })).rejects.toThrow(/back on 0\.1\.392 and running\. New cloud workspaces use 0\.1\.392 again\./);
    const said = c.stack.out.join('\n');
    expect(said).toContain('did not restart on them; run sideboard cloud upgrade again.');
    expect(said).not.toContain('run deploy --workspaces again');
    expect(env(c).secrets.SIDEBOARD_CLOUD_SPRITES).toContain('0.1.392');
    expect(readMacCloudState(c.dir).stack!.upgrade).toBeUndefined();
  }, 90_000);

  it('recovers a host an unfinished upgrade left with its service stopped', async () => {
    const c = await approved();
    c.host.bundle = BAD_BUNDLE;
    c.server.fake.plane.startFails = () => installed(c) === bundleDigest(BAD_BUNDLE);
    const revertHost = c.fly.revertHost.bind(c.fly);
    c.fly.revertHost = async () => {
      throw new Error('the connection dropped');
    };
    await expect(upgrade(c.deps, { release: NEW })).rejects.toThrow(/back failed too/);
    expect(c.link().running).toBe(false);
    c.fly.revertHost = revertHost;
    c.host.bundle = NEW_BUNDLE;
    expect(await upgrade(c.deps, { release: NEW })).toMatchObject({ host: 'upgraded' });
    expect(c.link().running).toBe(true);
    expect(installed(c)).toBe(bundleDigest(NEW_BUNDLE));
  }, 90_000);

  it('keeps the Sprite, its vault key, tokens, device id and data, and builds the new release’s workspace template', async () => {
    const c = await approved();
    c.sprite().disk.set('/data/vault.json', 'sealed');
    const before = { created: c.sprite().createdAt, url: c.sprite().name, env: env(c), device: readMacCloudState(c.dir).relay!.deviceId, execs: c.execs.length, calls: c.server.fake.calls.length };
    expect(before.env.secrets[VAULT_KEY_ENV]).toBeTruthy();
    c.host.bundle = NEW_BUNDLE;

    expect(await upgrade(c.deps, { release: NEW })).toEqual({ release: NEW, host: 'upgraded', workspaces: true });

    expect([c.sprite().createdAt, c.sprite().name]).toEqual([before.created, before.url]);
    expect(env(c).secrets[VAULT_KEY_ENV]).toBe(before.env.secrets[VAULT_KEY_ENV]);
    expect(env(c).env.SIDEBOARD_CLOUD_DEVICE_ID).toBe(before.env.env.SIDEBOARD_CLOUD_DEVICE_ID);
    expect(c.sprite().disk.get('/data/vault.json')).toBe('sealed');
    expect(readMacCloudState(c.dir).relay!.deviceId).toBe(before.device);
    expect(installed(c)).toBe(bundleDigest(NEW_BUNDLE));
    expect(c.sprite().disk.get(`/app.prev${APP_MARK}`)).toBe(bundleDigest(Buffer.from('host bundle')));
    expect(c.link().running).toBe(true);
    expect((await c.fly.listMachines(HOST))[0]).toMatchObject({ image: hostBundleImage(NEW_BUNDLE), metadata: { 'sideboard-release': NEW } });
    // Neither the host Sprite nor its service was ever removed.
    expect(c.server.fake.calls.slice(before.calls).filter((x) => new RegExp(`^DELETE /v1/sprites/${HOST}(/services/|$)`).test(x.op))).toEqual([]);
    expect(releaseInToml(c.dir)).toBe(NEW);
    expect((readMacCloudState(c.dir).stack!.sprites as { template?: string }).template).toBe(templateName('matt', NEW));
    expect(readMacCloudState(c.dir).stack!.upgrade).toBeUndefined();

    const again = c.execs.length;
    expect(await upgrade(c.deps, { release: NEW })).toMatchObject({ host: 'current' });
    expect(c.execs.slice(again).filter((e) => /host-(staged|active|reverted|ready)/.test(e.argv.join(' ')) || e.argv[1]?.startsWith('/tmp/'))).toEqual([]);
  }, 60_000);

  it('a release whose service does not stay up is undone: the old code and the old service run again', async () => {
    const c = await approved();
    const was = { env: env(c), installed: installed(c), image: (await c.fly.listMachines(HOST))[0]!.image };
    c.host.bundle = BAD_BUNDLE;
    c.server.fake.plane.startFails = () => installed(c) === bundleDigest(BAD_BUNDLE);
    await expect(upgrade(c.deps, { release: NEW })).rejects.toThrow(/did not come up on 0\.1\.393: .*The cloud host is back on 0\.1\.392 and running\./);
    expect(c.link().running).toBe(true);
    expect(installed(c)).toBe(was.installed);
    expect(env(c).secrets).toEqual(was.env.secrets);
    expect((await c.fly.listMachines(HOST))[0]).toMatchObject({ image: was.image, metadata: { 'sideboard-release': '0.1.392' } });
    expect(releaseInToml(c.dir)).toBe('0.1.392');
    expect(readMacCloudState(c.dir).stack!.upgrade).toBeUndefined();
    // Fixed, the same command finishes.
    c.host.bundle = NEW_BUNDLE;
    expect(await upgrade(c.deps, { release: NEW })).toMatchObject({ host: 'upgraded' });
    expect(installed(c)).toBe(bundleDigest(NEW_BUNDLE));
  }, 60_000);

  it('a failure while the new code is put beside the old one leaves the running host alone', async () => {
    const c = await approved();
    c.fault.setup = true;
    c.host.bundle = NEW_BUNDLE;
    const restarts = () => c.server.fake.calls.filter((x) => x.op.includes(`/services/${HOST_LINK_SERVICE}`) && !x.op.startsWith('GET ')).length;
    const before = restarts();
    await expect(upgrade(c.deps, { release: NEW })).rejects.toThrow(/disk full[\s\S]*Nothing was switched: the cloud host still runs 0\.1\.392\./);
    expect(restarts()).toBe(before);
    expect(installed(c)).toBe(bundleDigest(Buffer.from('host bundle')));
    c.fault.setup = false;
    expect(await upgrade(c.deps, { release: NEW })).toMatchObject({ host: 'upgraded' });
  }, 60_000);

  it('refuses a host bundle built from another release than the one asked for, before touching the host', async () => {
    const c = await approved();
    const execs = c.execs.length;
    c.host.bundle = Buffer.from('host bundle');
    c.deps.sprites = { ...c.deps.sprites!, bundle: async () => otherRelease };
    await expect(upgrade(c.deps, { release: NEW })).rejects.toThrow('The workspace bundle was built from release 0.1.390, not 0.1.393.');
    expect(c.execs.slice(execs).filter((e) => e.argv[1]?.startsWith('/tmp/'))).toEqual([]);
  }, 60_000);
});

describe('the host’s switch and revert scripts, run by a real shell on a directory standing in for the Sprite’s disk', () => {
  const sha = (c: string) => c.repeat(64);

  /** A disk with release `a` installed. The scripts run as written, with every absolute path moved under it. */
  function disk() {
    const root = mkdtempSync(join(tmpdir(), 'sbsp-switch-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    for (const d of ['usr/local/lib/sideboard-host', 'usr/local/bin', 'etc/sudoers.d', 'tmp', 'data']) mkdirSync(join(root, d), { recursive: true });
    const install = (dir: string, mark: string) => {
      mkdirSync(join(root, dir, 'dist'), { recursive: true });
      writeFileSync(join(root, dir, 'dist/index.js'), '');
      writeFileSync(join(root, dir, '.sideboard-bundle'), mark);
    };
    const run = (script: string) => {
      const moved = script.replace(/(?<![\w@.-])\/(app|etc|usr\/local|data|tmp)(?![\w-])/g, '@ROOT@/$1');
      // Nothing may reach this Mac’s own directories.
      expect(moved).not.toMatch(/(?<![\w@])\/(app|etc|usr\/local|data|tmp)\b/);
      const stubs = 'chown() { :; }\nvisudo() { :; }\ninstall() { while [ $# -gt 2 ]; do shift; done; cp "$1" "$2"; }\n';
      return spawnSync('sh', ['-c', stubs + moved.replaceAll('@ROOT@', root)], { encoding: 'utf8' });
    };
    const mark = (dir: string) => (existsSync(join(root, dir, '.sideboard-bundle')) ? readFileSync(join(root, dir, '.sideboard-bundle'), 'utf8') : null);
    install('app', sha('a'));
    return { root, install, run, mark };
  }

  it('switches to the staged install and keeps the old one, also when repeated; revert puts it back', () => {
    const d = disk();
    d.install('app.next', sha('b'));
    expect(d.run(hostSwitchScript(sha('b')))).toMatchObject({ status: 0, stdout: expect.stringContaining('host-active') });
    expect([d.mark('app'), d.mark('app.prev'), d.mark('app.next')]).toEqual([sha('b'), sha('a'), null]);
    // A rerun stages the same bundle again: the way back must stay the old release, not this one.
    d.install('app.next', sha('b'));
    expect(d.run(hostSwitchScript(sha('b'))).status).toBe(0);
    expect([d.mark('app'), d.mark('app.prev'), d.mark('app.next')]).toEqual([sha('b'), sha('a'), null]);
    expect(d.run(hostRevertScript(sha('b')))).toMatchObject({ status: 0, stdout: expect.stringContaining('host-reverted') });
    expect([d.mark('app'), d.mark('app.prev')]).toEqual([sha('a'), null]);
    expect(existsSync(join(d.root, 'usr/local/lib/sideboard-host/launch.cjs'))).toBe(true);
  });

  it('a revert after a switch that moved nothing never goes back to an older install', () => {
    const d = disk();
    d.install('app.prev', sha('0'));
    expect(d.run(hostRevertScript(sha('b'))).status).toBe(0);
    expect([d.mark('app'), d.mark('app.prev')]).toEqual([sha('a'), sha('0')]);
  });

  it('a switch with nothing staged fails and leaves the install; a switch cut off between its two moves can be reverted', () => {
    const d = disk();
    expect(d.run(hostSwitchScript(sha('b')))).toMatchObject({ status: 1, stderr: expect.stringContaining('no staged bundle') });
    expect(d.mark('app')).toBe(sha('a'));
    d.run(`mv /app /app.prev`);
    expect(d.run(hostRevertScript(sha('b'))).status).toBe(0);
    expect(d.mark('app')).toBe(sha('a'));
  });
});

/** A `.tgz` holding only `@sideboard-ai/core`'s package.json at 0.1.390. */
const otherRelease = tgz('node_modules/@sideboard-ai/core/package.json', JSON.stringify({ name: '@sideboard-ai/core', version: '0.1.390' }));

function tgz(name: string, body: string): Buffer {
  const header = Buffer.alloc(512);
  header.write(name, 0);
  header.write(Buffer.byteLength(body).toString(8).padStart(11, '0'), 124);
  header.write('0', 156);
  const data = Buffer.alloc(Math.ceil(Buffer.byteLength(body) / 512) * 512);
  data.write(body);
  return gzipSync(Buffer.concat([header, data, Buffer.alloc(1024)]));
}
