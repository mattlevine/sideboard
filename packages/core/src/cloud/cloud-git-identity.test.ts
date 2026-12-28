import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mirrorState } from './host/host-mirror-ops.js';
import { createAsked } from './host/orchestration.js';
import { listProjectId } from './list-ids.js';
import type { MirrorProject } from './mirror-wire.js';
import { MacMirror } from './mac-mirror.js';
import { macMirrorSource } from './mac-mirror-wiring.js';
import { setKeptOnThisMac, startMirroring } from './mac-mirror-settings.js';
import { startCloudStack, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { diskBytes, mirrorMac } from './testing/mirror-mac.js';
import { startPool } from './testing/pool-stack.js';

/**
 * A new cloud workspace commits with the git name and email the Mac has for that
 * project, held from the Mac's list so it works with the Mac off
 * (docs/system/self-hosted-cloud.md §25.3). Real git, relay, host and workspace
 * host; a fake Fly. No git config of the computer's own is read.
 */

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A commit as an agent there makes one: nothing supplies who. */
function cloudCommit(volume: string): string {
  const env = { PATH: process.env.PATH ?? '', HOME: join(volume, 'home'), GIT_CONFIG_NOSYSTEM: '1' };
  const run = (...args: string[]) => execFileSync('git', args, { cwd: join(volume, 'checkout'), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  run('commit', '-q', '--allow-empty', '-m', 'from the cloud');
  return run('log', '-1', '--format=%an <%ae> / %cn <%ce>');
}

describe('a new cloud workspace’s git identity', { timeout: 120_000 }, () => {
  let stack: CloudStack;
  const closers: (() => unknown)[] = [];
  afterEach(async () => {
    for (const close of closers.splice(0).reverse()) await close();
    await stack?.close();
    vi.unstubAllEnvs();
  });

  /** A Mac with one registered project and no chat in it: the cloud only has its list. */
  async function setup(globalConfig: string) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'cloud-git-identity-')));
    closers.push(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    writeFileSync(join(root, 'gitconfig'), globalConfig);
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'gitconfig'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    const hub = join(root, 'hub', 'owner', 'repo.git');
    mkdirSync(hub, { recursive: true });
    git(hub, 'init', '-q', '--bare', '-b', 'main');

    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const repo: { path: string } = { path: '' };
    const env = mirrorMac(() => mac, { repoSlug: () => 'owner/repo', projects: () => [repo.path], gitIdentity: macMirrorSource(() => null, () => root).gitIdentity });
    closers.push(() => env.close(), () => mac.close());
    repo.path = env.project('app');
    git(repo.path, 'init', '-q', '-b', 'main');
    writeFileSync(join(repo.path, 'kept.txt'), 'one\n');
    git(repo.path, 'add', '.');
    git(repo.path, 'commit', '-q', '-m', 'first');
    git(repo.path, 'remote', 'add', 'origin', hub);
    git(repo.path, 'push', '-q', 'origin', 'main');

    const pool = await startPool(stack, { gitBase: `file://${join(root, 'hub')}/` });
    closers.push(() => pool.close());

    /** As a create names the project: the Mac by its folder, the phone by the list's id. */
    const create = async (opId: string, by: 'mac' | 'phone') => {
      const spec = { repo: 'owner/repo', branch: 'main', title: 'New', harness: 'claude' as const };
      const done = await createAsked(pool.pool, opId, by === 'mac' ? { ...spec, project: repo.path } : ({ ...spec, projectId: listProjectId(repo.path) } as never));
      expect(done.state).toBe('applied');
      const id = String(done.outcome.workspaceId);
      await vi.waitFor(() => expect(pool.hostFor(id)?.checkoutReady).toBeTruthy(), { timeout: 20_000 });
      await pool.hostFor(id)!.checkoutReady;
      return pool.volumeFor(id)!;
    };
    return { env, mac, pool, repo: repo.path, create };
  }

  it('is the Mac’s for that project, with the Mac off, whoever named the project', async () => {
    const t = await setup('[user]\n\tname = Mac Person\n\temail = person@example.invalid\n');
    git(t.repo, 'config', 'user.email', 'work@example.invalid');
    await t.env.pass();
    t.mac.close();

    const want = 'Mac Person <work@example.invalid> / Mac Person <work@example.invalid>';
    // The phone first: the Mac's create would teach the host the folder.
    expect(cloudCommit(await t.create('from-the-phone', 'phone'))).toBe(want);
    expect(stack.host.machines.all()[0]!.project).toBe(listProjectId(t.repo));
    expect(cloudCommit(await t.create('from-the-mac', 'mac'))).toBe(want);

    // Only the clone asks: setup, run again on the same checkout, is handed none.
    const row = stack.host.machines.all()[0]!;
    const machine = { machineId: row.machineId, workspaceId: row.workspaceId, project: row.project, address: row.address ?? null };
    const launch = async (id: string, extra: { clone?: true }) => {
      const out = await t.pool.workspaces.releaseLaunchEnv(machine, { workspaceId: row.workspaceId, chatId: 'setup', harness: 'setup', ...extra }, id);
      return 'refused' in out ? out.refused : out.gitIdentity;
    };
    expect(await launch('L_setup', {})).toBeUndefined();
    expect(await launch('L_clone', { clone: true })).toEqual({ name: 'Mac Person', email: 'work@example.invalid' });

    // Held encrypted, in no log, and not handed to a device that reads the list.
    expect(JSON.stringify(stack.host.store.audit())).not.toContain('@example.invalid');
    expect(diskBytes(stack.host.store.dir).includes('@example.invalid')).toBe(false);
    const listed = mirrorState(stack.host).mirror.list(0, false);
    expect(listed.projects).toHaveLength(1);
    expect(JSON.stringify(listed)).not.toContain('@example.invalid');
    // Nor in what Fly holds of the machine.
    const machines = (t.pool.fly as unknown as { wsSpecs: Map<string, unknown> }).wsSpecs;
    expect(machines.size).toBe(2);
    expect(JSON.stringify([...machines.values()])).not.toContain('@example.invalid');
  });

  it('is never made up when the Mac has none', async () => {
    const t = await setup('');
    await t.env.pass();
    t.mac.close();
    const volume = await t.create('none', 'phone');
    expect(() => cloudCommit(volume)).toThrow(/auto-detection is disabled/);
  });

  it('goes for no project kept on this Mac, and is dropped when one becomes so', async () => {
    const t = await setup('[user]\n\tname = Mac Person\n\temail = person@example.invalid\n');
    await t.env.pass();
    const held = () => mirrorState(stack.host).mirror.identityFor({ project: t.repo, repo: 'owner/repo' });
    expect(held()).toEqual({ name: 'Mac Person', email: 'person@example.invalid' });

    setKeptOnThisMac(t.env.settingsDir, t.repo, true);
    const before = t.env.sent.length;
    await t.env.pass();
    expect(JSON.stringify(t.env.sent.slice(before))).not.toContain('@example.invalid');
    expect(held()).toEqual({});
    const volume = await t.create('kept', 'mac');
    expect(() => cloudCommit(volume)).toThrow(/auto-detection is disabled/);
  });
});

describe('the identity the Mac sends with a project', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    vi.unstubAllEnvs();
  });

  it('is never one read for another repo in the folder, or from before the project left the list', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'mirror-identity-')));
    dirs.push(dir);
    writeFileSync(join(dir, 'gitconfig'), '');
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(dir, 'gitconfig'));
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    const folder = join(dir, 'app');
    mkdirSync(folder);
    git(folder, 'init', '-q');
    const commitsAs = (email: string) => git(folder, 'config', 'user.email', email);
    git(folder, 'config', 'user.name', 'Mac Person');

    let slug = 'owner/first';
    let listed = true;
    let clock = 0;
    let sent: MirrorProject[] = [];
    const mirror = new MacMirror({
      dir: () => dir,
      host: () => 'host-1',
      now: () => clock,
      send: async (command) => void (command.cmd === 'directory' && (sent = command.projects ?? [])),
      source: {
        threads: () => [],
        projects: () => (listed ? [folder] : []),
        projectName: () => 'app',
        repoSlug: () => slug,
        gitIdentity: macMirrorSource(() => null, () => dir).gitIdentity,
        reachable: async (repos) => new Set(repos),
        configHome: () => dir,
      },
    });
    startMirroring(dir, 'host-1');
    const pass = async () => {
      clock += 5_000;
      await mirror.pass();
      expect(mirror.status().error).toBeNull();
      return sent.map((p) => [p.repo, p.identity?.email]);
    };

    commitsAs('first@example.invalid');
    expect(await pass()).toEqual([['owner/first', 'first@example.invalid']]);
    slug = 'owner/second';
    commitsAs('second@example.invalid');
    expect(await pass()).toEqual([['owner/second', 'second@example.invalid']]);

    listed = false;
    expect(await pass()).toEqual([]);
    listed = true;
    commitsAs('third@example.invalid');
    expect(await pass()).toEqual([['owner/second', 'third@example.invalid']]);
  });
});
