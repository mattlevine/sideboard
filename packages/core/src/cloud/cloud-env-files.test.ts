import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { applyIncoming } from '../mirror/apply.js';
import { inspectCheckout } from '../mirror/inspect.js';
import { takeSnapshot } from '../mirror/snapshot.js';
import { storeDir } from '../mirror/store.js';
import { makeWorld, move, put, sh, type World } from '../mirror/testing.js';
import { workspaceOp } from './client/client-flows.js';
import { sendMirrorCommand } from './client/mirror-client.js';
import { mirrorState } from './host/host-mirror-ops.js';
import { readEnvSent } from './mac-mirror-env.js';
import { stopMirroring } from './mac-mirror-settings.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { diskBytes, mirrorMac } from './testing/mirror-mac.js';
import { startWorkspaces, type TestMachine } from './testing/workspace-stack.js';

/**
 * C4 (docs/system/self-hosted-cloud.md §25.5): a workspace's env files go to
 * its cloud copy. A real relay, cloud host, Mac sender and workspace host.
 * Every token here is a made-up marker.
 */

const TAIL = 'MARKER0123456789abcdef0123456789';
const GH = `ghp_${TAIL}`;
const VALUE = 'marker-env-value-7f3a';

describe('C4: env files to the cloud copy', { timeout: 90_000 }, () => {
  let stack: CloudStack;
  let ws: Awaited<ReturnType<typeof startWorkspaces>> | undefined;
  const closers: (() => void)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) close();
    await ws?.close();
    ws = undefined;
    await stack?.close();
  });

  async function setup(deps: Parameters<typeof startWorkspaces>[1] = {}) {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const env = mirrorMac(() => mac, { repoSlug: () => 'owner/repo' });
    closers.push(() => env.close(), () => mac.close());
    ws = await startWorkspaces(stack, deps);
    const app = env.project('app');
    const chat = env.chat(app, { title: 'Fix the login', branchName: 'main' });
    const local = chat.worktreePath;
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: local });
    writeFileSync(join(local, '.gitignore'), '.env*\n');
    return { mac, env, app, chat, local };
  }

  async function machine(project: string, marker?: 'unreadable'): Promise<TestMachine> {
    const m = await ws!.machine({ project, ...(marker ? { marker } : {}) });
    mkdirSync(join(m.dir, 'checkout'), { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: join(m.dir, 'checkout') });
    m.start();
    await until(() => m.host.connected, 5000, 'workspace connected');
    return m;
  }

  const cloudFile = (m: TestMachine, path: string) => join(m.dir, 'checkout', path);
  const argv = (m: TestMachine, chatId: string) =>
    m.host.store
      .transcript(chatId)
      .filter((l) => l.role === 'agent' && l.text.startsWith('{'))
      .map((l) => (JSON.parse(l.text) as { argv: string[] }).argv.join(' '));

  it('has them in the checkout, and at $SIDEBOARD_ROOT_PATH, when setup runs (C5)', async () => {
    const { mac, env, app, local } = await setup();
    put(local, '.env', `API_URL=${VALUE}\n`);
    await env.pass();
    const m = await ws!.machine({ project: app });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: join(m.dir, 'checkout') });
    put(join(m.dir, 'checkout'), '.sideboard/settings.toml', `[scripts]\nsetup = 'cat .env > saw.txt; cat "$SIDEBOARD_ROOT_PATH/.env" >> saw.txt; cat .env'\n`);
    m.start();
    await until(() => m.host.connected, 5000, 'workspace connected');
    await workspaceOp(mac, m.workspaceId, 'send', { chatId: 'c1', text: 'go' });
    await until(() => argv(m, 'c1').length > 0, 15_000, 'the turn ran');
    expect(readFileSync(cloudFile(m, 'saw.txt'), 'utf8')).toBe(`API_URL=${VALUE}\nAPI_URL=${VALUE}\n`);
  });

  it('writes them into the cloud checkout before the turn, without tokens, and says which went and which did not', async () => {
    const { mac, env, app, local } = await setup();
    put(local, '.env', `API_URL=${VALUE}\nGITHUB_TOKEN=${GH}\nFLY_API_TOKEN=FlyV1 fm2_${TAIL}\n`);
    put(local, 'apps/web/.env.local', 'WEB=1\n');
    put(local, '.env.vpn', 'client\ndev tun\nremote vpn.example.invalid 1194\n');
    await env.pass();
    // Which names went and which were left out, for Settings. No values.
    expect(readEnvSent(env.settingsDir)).toMatchObject([
      {
        title: 'main',
        sent: ['.env', 'apps/web/.env.local'],
        left: [
          { file: '.env', key: 'GITHUB_TOKEN', why: 'token' },
          { file: '.env', key: 'FLY_API_TOKEN', why: 'token' },
          { file: '.env.vpn', why: 'vpn' },
        ],
      },
    ]);
    const wire = JSON.stringify(env.sent);
    expect(wire).not.toContain(TAIL);
    expect(wire).not.toContain(Buffer.from(GH).toString('base64').slice(0, 16));
    // Encrypted on the host's disk, and not named in its audit.
    expect(diskBytes(stack.dataDir).includes(VALUE)).toBe(false);
    expect(JSON.stringify(stack.host.store.audit())).not.toContain('apps/web');

    const m = await machine(app);
    await workspaceOp(mac, m.workspaceId, 'send', { chatId: 'c1', text: 'run the tests' });
    await until(() => argv(m, 'c1').length > 0, 15_000, 'the turn ran');
    expect(readFileSync(cloudFile(m, '.env'), 'utf8')).toBe(`API_URL=${VALUE}\n`);
    expect(readFileSync(cloudFile(m, 'apps/web/.env.local'), 'utf8')).toBe('WEB=1\n');
    expect(existsSync(cloudFile(m, '.env.vpn'))).toBe(false);
    // The agent is told what is missing, by name.
    expect(argv(m, 'c1')[0]).toContain('GITHUB_TOKEN in .env');
    expect(argv(m, 'c1')[0]).toContain('run the tests');
    // Tainted: these are raw credentials on the volume.
    expect(stack.host.machines.byWorkspace(m.workspaceId)!.taintMarker).toBe('present');
    const released = stack.host.store.audit().find((e) => e.event === 'launch-released')!;
    expect(released.data.envFiles).toBe(2);
  });

  it('writes none in a prompt automation’s workspace, even where the Mac mirrors the same branch', async () => {
    const { mac, env, app, local } = await setup();
    put(local, '.env', `API_URL=${VALUE}\nVERCEL_TOKEN=made-up\n`);
    await env.pass();
    const m = await ws!.machine({ project: app, kind: 'automation', promptAutomation: { id: 'p1', macPath: null, sealed: false } });
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: join(m.dir, 'checkout') });
    m.start();
    await until(() => m.host.connected, 5000, 'workspace connected');
    await workspaceOp(mac, m.workspaceId, 'send', { chatId: 'c1', text: 'go' });
    await until(() => argv(m, 'c1').length > 0, 15_000, 'the turn ran');
    expect(existsSync(cloudFile(m, '.env'))).toBe(false);
    expect(stack.host.store.audit().find((e) => e.event === 'launch-released')!.data.envFiles).toBe(0);
  });

  it('delivers none before the taint is written: not without the marker, the ledger or the metadata', async () => {
    let metadata = false;
    const { mac, env, app, local } = await setup({ recordTaintMetadata: async () => metadata });
    put(local, '.env', `API_URL=${VALUE}\n`);
    await env.pass();
    const unmarked = await machine(app, 'unreadable');
    await workspaceOp(mac, unmarked.workspaceId, 'send', { chatId: 'c', text: 'x' });
    await until(() => unmarked.host.store.transcript('c').some((l) => l.text.includes('Could not start')), 10_000, 'refused');
    expect(existsSync(cloudFile(unmarked, '.env'))).toBe(false);
    const marked = await machine(app);
    await workspaceOp(mac, marked.workspaceId, 'send', { chatId: 'c', text: 'x' });
    await until(() => marked.host.store.transcript('c').some((l) => l.text.includes('Could not start')), 10_000, 'refused');
    expect(existsSync(cloudFile(marked, '.env'))).toBe(false);
    expect(stack.host.store.audit().some((e) => e.event === 'launch-withheld' && e.data.reason === 'taint metadata not recorded')).toBe(true);
    metadata = true;
    await workspaceOp(mac, marked.workspaceId, 'send', { chatId: 'd', text: 'x' });
    await until(() => argv(marked, 'd').length > 0, 15_000, 'the turn ran');
    expect(readFileSync(cloudFile(marked, '.env'), 'utf8')).toBe(`API_URL=${VALUE}\n`);
  });

  it('refuses a token or a key that arrives anyway, and takes nothing for a workspace not on the list', async () => {
    const { mac, env, app, local } = await setup();
    put(local, '.env', 'A=1\n');
    await env.pass();
    const workspaceId = (env.sent.find((c) => c.cmd === 'env') as { workspaceId: string }).workspaceId;
    const file = (path: string, text: string) => ({ path, data: Buffer.from(text).toString('base64'), ignored: true });
    const result = await sendMirrorCommand(mac, { cmd: 'env', workspaceId, files: [file('.env', `GITHUB_TOKEN=${GH}\n`), file('.env.ok', 'B=1\n'), file('../x', 'x')], left: [] });
    expect(result).toEqual({ refused: [{ file: '.env', why: 'token' }, { file: '../x', why: 'outside' }] });
    const held = mirrorState(stack.host).mirror.envFor({ project: app, repo: 'owner/repo', branch: 'main' })!;
    expect(held.files.map((f) => f.path)).toEqual(['.env.ok']);
    expect(JSON.stringify(held)).not.toContain(TAIL);
    await expect(sendMirrorCommand(mac, { cmd: 'env', workspaceId: 'nope', files: [], left: [] })).rejects.toThrow('not in the mirror list');
    // Another repo or branch gets nothing.
    expect(mirrorState(stack.host).mirror.envFor({ project: app, repo: 'owner/repo', branch: 'other' })).toBeNull();
    expect(mirrorState(stack.host).mirror.envFor({ project: app, repo: 'other/repo', branch: 'main' })).toBeNull();
  });

  it('follows the Mac: a change and a removal go, and stopping the mirror removes the copy', async () => {
    const { env, app, local } = await setup();
    const held = () => mirrorState(stack.host).mirror.envFor({ project: app, repo: 'owner/repo', branch: 'main' });
    const names = () => held()?.files.map((f) => f.path);
    put(local, '.env', 'A=1\n');
    await env.pass();
    expect(names()).toEqual(['.env']);
    // A file edited by hand, with no chat touched, is seen on the next look.
    put(local, '.env.local', 'B=1\n');
    env.touch(env.threads[0]!);
    await env.pass();
    expect(names()).toEqual(['.env', '.env.local']);
    rmSync(join(local, '.env'));
    env.touch(env.threads[0]!);
    await env.pass();
    expect(names()).toEqual(['.env.local']);
    stopMirroring(env.settingsDir);
    await env.mirror.pass();
    expect(held()).toBeNull();
    expect(readEnvSent(env.settingsDir)).toEqual([]);
  });
});

describe('C4: env files are never in a mirror bundle', { timeout: 60_000 }, () => {
  let world: World;
  afterEach(() => world.clean());

  it('leaves an uncommitted VPN config or private key out of the snapshot, names it, and the Mac keeps it', async () => {
    world = makeWorld();
    const key = (mark: string) => `-----BEGIN ${'OPENSSH'} PRIVATE KEY-----\n${mark}\n-----END ${'OPENSSH'} PRIVATE KEY-----\n`;
    const wg = `[Interface]\nPrivateKey = ${'B'.repeat(43)}=\n`;
    put(world.mac, '.env.example', 'A=1\n');
    put(world.mac, 'wg/office.conf', '[Interface]\n# fill in your key\n');
    sh(world.mac, 'add', '-f', '.env.example', 'wg/office.conf');
    sh(world.mac, 'commit', '-qm', 'templates');
    // Uncommitted: a filled-in template, a new config, a staged key, and lines added to a committed env file.
    put(world.mac, 'wg/office.conf', wg);
    put(world.mac, 'office.ovpn', `client\ndev tun\nremote vpn.example.invalid 1194\n# ${VALUE}\n`);
    put(world.mac, 'dev.key', key('bWFya2VyLWtleQ=='));
    sh(world.mac, 'add', 'dev.key');
    put(world.mac, '.env.example', `A=1\nSIGNING="${key('bWFya2VyLWVudg==').trim()}"\nWG_KEY=${VALUE}\nB=2\n`);
    const r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    if (!r.ok) throw new Error(r.detail);
    const store = storeDir('mac');
    for (const tree of [r.snapshot.work, r.snapshot.staged]) {
      expect(sh(store, 'ls-tree', '-r', '--name-only', tree)).not.toMatch(/office\.ovpn|dev\.key/);
      expect(sh(store, 'cat-file', '-p', `${tree}:wg/office.conf`)).toBe('[Interface]\n# fill in your key\n');
    }
    expect(sh(store, 'cat-file', '-p', `${r.snapshot.work}:.env.example`)).toBe('A=1\nB=2\n');
    expect(r.snapshot.manifest.named.filter((n) => n.kind === 'not-carried').map((n) => (n.kind === 'not-carried' ? [n.name, n.reason] : []))).toEqual([
      ['dev.key', 'a private key'],
      ['office.ovpn', 'a VPN config'],
      ['wg/office.conf', 'a VPN config'],
    ]);
    await move(world, 'mac', 'cloud', { hold: false });
    expect(existsSync(join(world.cloud, 'office.ovpn'))).toBe(false);
    put(world.cloud, 'b.txt', 'from the cloud\n');
    expect((await move(world, 'cloud', 'mac')).status).toBe('applied');
    expect(readFileSync(join(world.mac, 'wg/office.conf'), 'utf8')).toBe(wg);
    expect(readFileSync(join(world.mac, 'dev.key'), 'utf8')).toBe(key('bWFya2VyLWtleQ=='));
    expect(sh(world.mac, 'show', ':dev.key')).toBe(key('bWFya2VyLWtleQ=='));
    expect(existsSync(join(world.mac, 'office.ovpn'))).toBe(true);
    expect(readFileSync(join(world.mac, '.env.example'), 'utf8')).toContain('SIGNING=');
  });

  const template = (endpoint: string, note = '') => `[Interface]\n# fill in your key\n\n# and your address${note}\n\n[Peer]\nEndpoint = ${endpoint}\n`;
  const filled = `[Interface]\nPrivateKey = ${'C'.repeat(43)}=\n\n# and your address\n\n[Peer]\nEndpoint = mine.example.invalid:51820\n`;

  /** A committed template, filled in on the Mac and left uncommitted, with the cloud holding the committed one. */
  async function filledIn() {
    world = makeWorld();
    put(world.mac, 'wg/office.conf', template('vpn.example.invalid:51820'));
    sh(world.mac, 'add', '.');
    sh(world.mac, 'commit', '-qm', 'template');
    await move(world, 'mac', 'cloud', { hold: false });
    put(world.mac, 'wg/office.conf', filled);
    await move(world, 'mac', 'cloud', { hold: false });
    expect(readFileSync(join(world.cloud, 'wg/office.conf'), 'utf8')).toBe(template('vpn.example.invalid:51820'));
  }

  it('keeps every uncommitted line of a filled-in template when the cloud edits the template', async () => {
    await filledIn();
    put(world.cloud, 'wg/office.conf', template('vpn.example.invalid:51820', ' (from the cloud)'));
    const back = await move(world, 'cloud', 'mac');
    expect(back.status === 'applied' && back.conflicts).toEqual([]);
    expect(readFileSync(join(world.mac, 'wg/office.conf'), 'utf8')).toBe(filled.replace('# and your address', '# and your address (from the cloud)'));
    // The Mac sends HEAD's version again: that is not read as undoing the cloud's line.
    put(world.mac, 'a.txt', 'mac\n');
    await move(world, 'mac', 'cloud', { hold: false });
    expect(readFileSync(join(world.cloud, 'wg/office.conf'), 'utf8')).toBe(template('vpn.example.invalid:51820', ' (from the cloud)'));
  });

  it('keeps the Mac’s file and names a conflict when both changed the same line', async () => {
    await filledIn();
    put(world.cloud, 'wg/office.conf', template('cloud.example.invalid:51820'));
    const back = await move(world, 'cloud', 'mac');
    if (back.status !== 'applied') throw new Error(back.status);
    expect(back.conflicts).toEqual([{ path: 'wg/office.conf', savedAs: '.context/mirror/cloud/wg/office.conf' }]);
    expect(readFileSync(join(world.mac, 'wg/office.conf'), 'utf8')).toBe(filled);
    expect(readFileSync(join(world.mac, '.context/mirror/cloud/wg/office.conf'), 'utf8')).toBe(template('cloud.example.invalid:51820'));
  });

  it('keeps the Mac’s file when the cloud deletes the template', async () => {
    await filledIn();
    rmSync(join(world.cloud, 'wg/office.conf'));
    const back = await move(world, 'cloud', 'mac');
    if (back.status !== 'applied') throw new Error(back.status);
    expect(back.conflicts.map((c) => c.path)).toEqual(['wg/office.conf']);
    expect(readFileSync(join(world.mac, 'wg/office.conf'), 'utf8')).toBe(filled);
  });

  it('leaves uncommitted ones out of what is sent, and an apply keeps the receiver’s own', async () => {
    world = makeWorld();
    put(world.mac, '.gitignore', 'node_modules/\n');
    put(world.mac, '.worktreeinclude', '.env\nconfig/local.yml\n');
    put(world.mac, '.env', `A=${VALUE}\n`);
    put(world.mac, 'apps/web/.env.local', `B=${VALUE}\n`);
    put(world.mac, 'config/local.yml', `c: ${VALUE}\n`);
    put(world.mac, '.env.staged', `D=${VALUE}\n`);
    sh(world.mac, 'add', '-f', '.env.staged');
    const r = await takeSnapshot(await inspectCheckout(world.mac), { storePath: storeDir('mac') });
    if (!r.ok) throw new Error(r.detail);
    const store = storeDir('mac');
    const objects = sh(store, 'rev-list', '--objects', r.snapshot.id).split('\n').map((l) => l.split(' ')[0]!).filter(Boolean);
    const all = execFileSync('git', ['cat-file', '--batch'], { cwd: store, input: `${objects.join('\n')}\n`, maxBuffer: 16 * 1024 * 1024 });
    expect(all.includes(VALUE)).toBe(false);
    expect(r.snapshot.manifest.leftOut).toEqual(['config/local.yml']);

    // The cloud has its own copies (delivered on the env path): an apply neither deletes nor lists them.
    put(world.cloud, 'config/local.yml', 'c: cloud\n');
    put(world.cloud, '.env', 'A=cloud\n');
    put(world.mac, 'a.txt', 'changed\n');
    await move(world, 'mac', 'cloud', { hold: false });
    expect(readFileSync(join(world.cloud, 'a.txt'), 'utf8')).toBe('changed\n');
    expect(readFileSync(join(world.cloud, 'config/local.yml'), 'utf8')).toBe('c: cloud\n');
    expect(readFileSync(join(world.cloud, '.env'), 'utf8')).toBe('A=cloud\n');
    // And back: the cloud's snapshot leaves the listed file out too, so the Mac keeps its own, staged file and all.
    put(world.cloud, 'b.txt', 'from the cloud\n');
    const back = await move(world, 'cloud', 'mac');
    expect(back.status).toBe('applied');
    expect(readFileSync(join(world.mac, 'config/local.yml'), 'utf8')).toBe(`c: ${VALUE}\n`);
    expect(readFileSync(join(world.mac, '.env'), 'utf8')).toBe(`A=${VALUE}\n`);
    expect(sh(world.mac, 'show', ':.env.staged')).toBe(`D=${VALUE}\n`);
    await applyIncoming(world.mac, { storePath: storeDir('mac') });
    expect(readFileSync(join(world.mac, 'config/local.yml'), 'utf8')).toBe(`c: ${VALUE}\n`);
  });
});
