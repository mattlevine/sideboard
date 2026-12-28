import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { REMOTE_CLOUD_PATH } from '../relay/cloud-http.js';
import { saveEnvironmentPatch } from '../store/env-vars.js';
import { bundleRelease, refuseOtherRelease } from './bundle-release.js';
import { deploy, VAULT_KEY_ENV, type CloudCliDeps } from './cli/deploy.js';
import { status } from './cli/manage.js';
import { upgrade } from './cli/upgrade.js';
import { BUSY_SCRIPT } from './cli/upgrade-busy.js';
import { workspaceOp } from './client/client-flows.js';
import { readMacCloudState, updateMacCloudState } from './mac-state.js';
import { defaultStackConfig, readStackConfig, setStackRelease, stackConfigPath, writeStackConfig } from './stack-config.js';
import { canary, startCloudStack, until } from './testing/cloud-stack.js';
import { startCliStack, TEST_IMAGE, type CliStack } from './testing/cli-stack.js';
import { approveAsOwner } from './testing/flows.js';
import { startWorkspaces } from './testing/workspace-stack.js';
import { STACK_PROTOCOL, STACK_PROTOCOL_SINCE } from './workspace/wire.js';

/**
 * `sideboard cloud upgrade` on a Fly Machines host (docs/system/self-hosted-cloud.md §9.3): a real relay, the fake
 * Machines API, and real in-process cloud hosts on a volume that stays. The Sprites host is in
 * sprites/host-upgrade.test.ts.
 */

const image = (byte: string) => `ghcr.io/example/sideboard-cloud-host@sha256:${byte.repeat(32)}`;
const IMAGES: Record<string, string> = { '0.1.392': TEST_IMAGE, '0.1.393': image('ef'), '0.1.394': image('12') };
const OLD = '0.1.392';
const NEW = '0.1.393';

let stack: CliStack | null = null;
afterEach(async () => {
  await stack?.close();
  stack = null;
});

const releaseInToml = (s: CliStack) => /^release\s*=\s*"([^"]+)"/m.exec(readFileSync(stackConfigPath(s.dir), 'utf8'))![1];
const calls = (s: CliStack, from: number) => s.fly.calls.slice(from).map((c) => c.method);
const hostMachine = (s: CliStack) => s.fly.apps.get('matt-host')!.machines[0]!;
const running = (s: CliStack) => s.hosts.at(-1)!.host;

/** A deployed and approved host on 0.1.392, with one key in its vault. */
async function approved(opts: { workspaces?: boolean } = {}) {
  const s = (stack = await startCliStack());
  const secret = canary();
  saveEnvironmentPatch({ ANTHROPIC_API_KEY: secret });
  const deps: CloudCliDeps = {
    ...s.deps,
    startWaitS: 8,
    resolveImage: async (release) => IMAGES[release]!,
    resolveWorkspaceImage: async (release) => `ghcr.io/example/sideboard-workspace@sha256:${release === OLD ? 'cd' : 'ce'}`.padEnd(`ghcr.io/example/sideboard-workspace@sha256:`.length + 64, '0'),
  };
  const first = deploy(deps, { waitForApprovalMs: 20_000, workspaces: opts.workspaces });
  await until(() => Boolean(readMacCloudState(s.dir).execKey), 10_000, 'deploy read the key');
  const agent = s.agent();
  await agent.start();
  await until(() => agent.status().view.kind === 'approve', 5000, 'approve view');
  expect((await agent.approve(['env::ANTHROPIC_API_KEY'])).ok).toBe(true);
  expect((await first).approved).toBe(true);
  return { s, deps, agent, secret };
}

describe('sideboard cloud upgrade on a Fly Machines host', () => {
  it('moves the host to the new release and keeps its identity key, vault, approval, device id and disk; running it again changes nothing', async () => {
    const { s, deps, secret } = await approved({ workspaces: true });
    const before = { identity: running(s).identity.publicKey, device: readMacCloudState(s.dir).relay!.deviceId, ownerBound: readMacCloudState(s.dir).ownerBound, machine: hostMachine(s).id, secrets: await s.fly.listSecrets('matt-host') };
    writeFileSync(stackConfigPath(s.dir), `# mine\n${readFileSync(stackConfigPath(s.dir), 'utf8')}`);
    const from = s.fly.calls.length;

    expect(await upgrade(deps, { release: NEW })).toEqual({ release: NEW, host: 'upgraded', workspaces: true });

    expect(hostMachine(s)).toMatchObject({ id: before.machine, image: IMAGES[NEW], metadata: { 'sideboard-release': NEW } });
    // The restarted host, on the same volume.
    expect(running(s).identity.publicKey).toBe(before.identity);
    expect(running(s).binding).toBe('bound');
    expect(running(s).store.vault().items.map((i) => (i as { value?: string }).value)).toContain(secret);
    expect(readMacCloudState(s.dir).relay!.deviceId).toBe(before.device);
    expect(readMacCloudState(s.dir).ownerBound).toEqual(before.ownerBound);
    expect(await s.fly.listSecrets('matt-host')).toEqual(before.secrets);
    expect(before.secrets).toContain(VAULT_KEY_ENV);
    // Nothing was made, deleted or approved again; new workspaces get the new image.
    expect(calls(s, from).filter((m) => /^(create|delete|destroy)/.test(m))).toEqual([]);
    expect(JSON.parse(hostMachine(s).spec.env.SIDEBOARD_CLOUD_WORKSPACES!).image).toContain('@sha256:ce');
    expect([releaseInToml(s), readFileSync(stackConfigPath(s.dir), 'utf8').startsWith('# mine\n')]).toEqual([NEW, true]);
    expect(readMacCloudState(s.dir).stack).toMatchObject({ release: NEW, image: IMAGES[NEW] });
    expect(readMacCloudState(s.dir).stack!.upgrade).toBeUndefined();
    expect((await status(deps)).problems).toEqual([]);
    expect(s.out.join('\n')).not.toContain(secret);

    const again = s.fly.calls.length;
    expect(await upgrade(deps, { release: NEW })).toMatchObject({ host: 'current' });
    expect(calls(s, again).filter((m) => /Host$|^restartMachine|^setSecrets/.test(m))).toEqual([]);
    // With nothing left to change there is nothing a running turn has to wait for.
    busyAnswers(s, [{ title: 'Fix login', turns: 1, creating: false }]);
    expect(await upgrade(deps, { release: NEW })).toMatchObject({ host: 'current' });
  }, 60_000);

  it('a release that does not come up is undone: the old one runs again, and stack.toml is unchanged', async () => {
    const { s, deps } = await approved();
    s.fly.brokenImages.add(IMAGES[NEW]!);
    await expect(upgrade({ ...deps, startWaitS: 1 }, { release: NEW })).rejects.toThrow(/did not come up on 0\.1\.393: it did not reconnect to your relay\. The cloud host is back on 0\.1\.392 and running\./);
    expect(hostMachine(s)).toMatchObject({ image: TEST_IMAGE, metadata: { 'sideboard-release': OLD } });
    expect(releaseInToml(s)).toBe(OLD);
    expect(readMacCloudState(s.dir).stack!.upgrade).toBeUndefined();
    expect((await status(deps)).problems).toEqual([]);
    // Fixed, the same command finishes.
    s.fly.brokenImages.clear();
    expect(await upgrade(deps, { release: NEW })).toMatchObject({ host: 'upgraded' });
    expect(hostMachine(s).image).toBe(IMAGES[NEW]);
  }, 60_000);

  it('a failure before the switch leaves the running host alone', async () => {
    const { s, deps } = await approved();
    const host = running(s);
    const stage = s.fly.stageHost.bind(s.fly);
    s.fly.stageHost = async () => {
      throw new Error('the upload was cut off');
    };
    const from = s.fly.calls.length;
    await expect(upgrade(deps, { release: NEW })).rejects.toThrow('the upload was cut off\nNothing was switched: the cloud host still runs 0.1.392.');
    expect(calls(s, from).filter((m) => /switchHost|revertHost|restartMachine/.test(m))).toEqual([]);
    expect(running(s)).toBe(host);
    s.fly.stageHost = stage;
    expect(await upgrade(deps, { release: NEW })).toMatchObject({ host: 'upgraded' });
  }, 60_000);

  /** The command dies with the switch made: the switch call fails after its effect, and so does the way back. */
  async function diedMidSwitch() {
    const made = await approved();
    const { s, deps } = made;
    const [switchHost, revertHost] = [s.fly.switchHost.bind(s.fly), s.fly.revertHost.bind(s.fly)];
    s.fly.switchHost = async (...args) => {
      await switchHost(...args);
      throw new Error('the connection dropped');
    };
    s.fly.revertHost = async () => {
      throw new Error('the connection dropped');
    };
    await expect(upgrade(deps, { release: NEW })).rejects.toThrow(/Putting 0\.1\.392 back failed too \(the connection dropped\)\. Run sideboard cloud upgrade again\./);
    expect(readMacCloudState(s.dir).stack!.upgrade).toEqual({ from: { image: TEST_IMAGE, release: OLD }, to: { image: IMAGES[NEW], release: NEW } });
    expect(releaseInToml(s)).toBe(OLD);
    Object.assign(s.fly, { switchHost, revertHost });
    return made;
  }

  it('a run that died after the switch is finished by the next one, which restarts the host rather than trust it', async () => {
    const { s, deps } = await diedMidSwitch();
    const from = s.fly.calls.length;
    expect(await upgrade(deps, { release: NEW })).toMatchObject({ host: 'upgraded' });
    expect(calls(s, from)).toContain('switchHost');
    expect(readMacCloudState(s.dir).stack!.upgrade).toBeUndefined();
    expect(releaseInToml(s)).toBe(NEW);
  }, 60_000);

  it('after a run that died, a newer release first goes back to what ran, so that stays the way back', async () => {
    const { s, deps } = await diedMidSwitch();
    s.fly.brokenImages.add(IMAGES['0.1.394']!);
    const from = s.fly.calls.length;
    await expect(upgrade({ ...deps, startWaitS: 1 }, { release: '0.1.394' })).rejects.toThrow(/back on 0\.1\.392 and running/);
    expect(calls(s, from).filter((m) => /Host$/.test(m))).toEqual(['revertHost', 'stageHost', 'switchHost', 'revertHost']);
    expect(hostMachine(s).image).toBe(TEST_IMAGE);
  }, 60_000);

  /** `fly exec` answering the running-turns check with each of `answers` in turn. */
  function busyAnswers(s: CliStack, ...answers: ({ title: string; turns: number; creating: boolean }[] | 'error')[]) {
    const exec = s.fly.exec.bind(s.fly);
    s.fly.exec = async (app, id, cmd) => {
      if (cmd[1] !== '-e') return exec(app, id, cmd);
      const next = answers.length > 1 ? answers.shift()! : answers[0]!;
      return next === 'error' ? { exitCode: 1, stdout: '', stderr: 'node: no such file' } : { exitCode: 0, stdout: JSON.stringify(next), stderr: '' };
    };
  }
  const turn = [{ title: 'Fix login', turns: 1, creating: false }];

  it('refuses while a cloud turn runs, including one that starts while the release is put on the host; --force says what stops', async () => {
    const { s, deps } = await approved();
    busyAnswers(s, turn);
    let from = s.fly.calls.length;
    await expect(upgrade(deps, { release: NEW })).rejects.toThrow(/1 cloud turn is running \(“Fix login”\)\. So nothing was changed\. Wait for it to finish, or run sideboard cloud upgrade --force: running turns can be terminated \(a workspace the restarted host turns away, and any workspace whose host stays away for 5 minutes, stops itself/);
    expect(calls(s, from).filter((m) => /Host$|^restartMachine/.test(m))).toEqual([]);
    busyAnswers(s, [], turn);
    from = s.fly.calls.length;
    await expect(upgrade(deps, { release: NEW })).rejects.toThrow(/So the cloud host still runs 0\.1\.392; the new release is staged beside it\./);
    expect(calls(s, from).filter((m) => /Host$/.test(m))).toEqual(['stageHost']);
    busyAnswers(s, 'error');
    await expect(upgrade(deps, { release: NEW })).rejects.toThrow(/Could not check for running cloud turns \(node: no such file\), so nothing was changed\./);
    busyAnswers(s, turn);
    expect(await upgrade(deps, { release: NEW, force: true })).toMatchObject({ host: 'upgraded' });
    expect(s.out.join('\n')).toMatch(/1 cloud turn is running \(“Fix login”\)\. Going ahead \(--force\)/);
  }, 60_000);

  it('refuses a downgrade, a host this Mac has not approved, a locked cloud and a stopped host, and changes nothing', async () => {
    const { s, deps } = await approved();
    const from = s.fly.calls.length;
    await expect(upgrade(deps, { release: '0.1.391' })).rejects.toThrow(/Downgrading is not supported/);
    await expect(upgrade(deps, { release: 'latest' })).rejects.toThrow('Not a release version: latest');
    const bound = readMacCloudState(s.dir).ownerBound;
    updateMacCloudState((st) => ({ ...st, ownerBound: undefined }), s.dir);
    await expect(upgrade(deps, { release: NEW })).rejects.toThrow(/has not approved this cloud host/);
    updateMacCloudState((st) => ({ ...st, ownerBound: bound, stack: { ...(st.stack ?? {}), sprites: { lockedAt: 1 } } }), s.dir);
    await expect(upgrade(deps, { release: NEW })).rejects.toThrow(/This cloud is locked/);
    updateMacCloudState((st) => ({ ...st, stack: { ...(st.stack ?? {}), sprites: {} } }), s.dir);
    hostMachine(s).state = 'stopped';
    await expect(upgrade(deps, { release: NEW })).rejects.toThrow(/The cloud host is stopped, so nothing was changed/);
    expect(calls(s, from).filter((m) => /Host$|^restartMachine|^setSecrets|^create/.test(m))).toEqual([]);
  }, 60_000);

  /** The host exits after the restart that gives new workspaces their image, for as long as `dies` says. */
  function diesOnWorkspaceRestart(s: CliStack, dies: () => boolean) {
    const restart = s.fly.restartMachine.bind(s.fly);
    s.fly.restartMachine = async (...args) => {
      const out = await restart(...args);
      if (dies()) s.fly.crashHost(args[0]);
      return out;
    };
    return () => void (s.fly.restartMachine = restart);
  }
  const workspaceImage = (s: CliStack) => JSON.parse(hostMachine(s).spec.env.SIDEBOARD_CLOUD_WORKSPACES!).image as string;

  it('a host that exits after the workspace restart is not a success: it is put back, and a rerun upgrades it', async () => {
    const { s, deps } = await approved({ workspaces: true });
    const fixed = diesOnWorkspaceRestart(s, () => hostMachine(s).image === IMAGES[NEW]);
    await expect(upgrade({ ...deps, startWaitS: 1 }, { release: NEW })).rejects.toThrow(/did not come up on 0\.1\.393: it did not reconnect to your relay\. The cloud host is back on 0\.1\.392 and running\. New cloud workspaces use 0\.1\.392 again\./);
    expect(hostMachine(s).image).toBe(TEST_IMAGE);
    expect(workspaceImage(s)).toContain('@sha256:cd');
    expect(releaseInToml(s)).toBe(OLD);
    expect(readMacCloudState(s.dir).stack!.upgrade).toBeUndefined();
    expect((await status(deps)).problems).toEqual([]);
    fixed();
    expect(await upgrade(deps, { release: NEW })).toMatchObject({ host: 'upgraded' });
    expect(workspaceImage(s)).toContain('@sha256:ce');
  }, 60_000);

  it('when the way back fails too, the upgrade stays pending and a rerun does not call the host current', async () => {
    const { s, deps } = await approved({ workspaces: true });
    const revertHost = s.fly.revertHost.bind(s.fly);
    const fixed = diesOnWorkspaceRestart(s, () => hostMachine(s).image === IMAGES[NEW]);
    s.fly.revertHost = async () => {
      throw new Error('the connection dropped');
    };
    await expect(upgrade({ ...deps, startWaitS: 1 }, { release: NEW })).rejects.toThrow(/Putting 0\.1\.392 back failed too \(the connection dropped\)/);
    expect(readMacCloudState(s.dir).stack!.upgrade).toBeDefined();
    fixed();
    s.fly.revertHost = revertHost;
    expect(await upgrade(deps, { release: NEW })).toMatchObject({ host: 'upgraded' });
    expect(running(s).binding).toBe('bound');
    expect(workspaceImage(s)).toContain('@sha256:ce');
    expect(readMacCloudState(s.dir).stack!.upgrade).toBeUndefined();
  }, 60_000);

  it('asks about running turns again right before the workspace restart, a secrets restart and a rollback', async () => {
    const { s, deps } = await approved({ workspaces: true });
    // None before the upgrade or the switch; one by the time the workspaces are moved.
    busyAnswers(s, [], [], turn);
    let from = s.fly.calls.length;
    await expect(upgrade(deps, { release: NEW })).rejects.toThrow(/So new cloud workspaces still use the old release until you run sideboard cloud upgrade again \(the cloud host already runs 0\.1\.393\)/);
    expect(calls(s, from).filter((m) => /^restartMachine|^setSecrets/.test(m))).toEqual([]);

    // A secrets change that never reached the host, with the host otherwise current.
    updateMacCloudState((st) => ({ ...st, stack: { ...(st.stack ?? {}), secretsVersion: Number(st.stack?.machineSecretsVersion ?? 0) + 100 } }), s.dir);
    busyAnswers(s, turn);
    from = s.fly.calls.length;
    await expect(upgrade(deps, { release: NEW })).rejects.toThrow(/1 cloud turn is running/);
    expect(calls(s, from).filter((m) => /Host$|^restartMachine|^setSecrets/.test(m))).toEqual([]);
  }, 60_000);

  it('does not roll an earlier upgrade back over a running turn', async () => {
    const { s, deps } = await diedMidSwitch();
    busyAnswers(s, turn);
    const from = s.fly.calls.length;
    await expect(upgrade(deps, { release: '0.1.394' })).rejects.toThrow(/1 cloud turn is running/);
    expect(calls(s, from).filter((m) => /Host$|^restartMachine/.test(m))).toEqual([]);
  }, 60_000);

  it('a relay or machine read that fails once after the switch does not roll a healthy upgrade back', async () => {
    const { s, deps } = await approved();
    const real = deps.relay.fetchImpl ?? fetch;
    const failing = { relay: 0, machine: 0 };
    const flaky: CloudCliDeps = {
      ...deps,
      relay: {
        ...deps.relay,
        fetchImpl: (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
          if (failing.relay && init?.method !== 'POST' && String(input).endsWith(REMOTE_CLOUD_PATH)) return new Response('bad gateway', { status: (failing.relay--, 502) });
          return real(input, init);
        }) as typeof fetch,
      },
    };
    const switchHost = s.fly.switchHost.bind(s.fly);
    const waitMachine = s.fly.waitMachine.bind(s.fly);
    s.fly.switchHost = async (...args) => {
      const out = await switchHost(...args);
      Object.assign(failing, { relay: 1, machine: 1 });
      return out;
    };
    s.fly.waitMachine = async (...args) => {
      if (failing.machine && failing.machine--) throw new Error('Fly GET wait: 502');
      return waitMachine(...args);
    };
    const from = s.fly.calls.length;
    expect(await upgrade(flaky, { release: NEW })).toMatchObject({ host: 'upgraded' });
    expect(failing).toEqual({ relay: 0, machine: 0 });
    expect(calls(s, from)).not.toContain('revertHost');
  }, 60_000);

  it('does not take a host whose state could not be read for a stopped one: a running turn is still refused', async () => {
    const { s, deps } = await approved();
    busyAnswers(s, turn);
    s.fly.waitMachine = async () => {
      throw new Error('Fly GET wait: 502');
    };
    const from = s.fly.calls.length;
    await expect(upgrade({ ...deps, startWaitS: 1 }, { release: NEW })).rejects.toThrow(/1 cloud turn is running/);
    expect(calls(s, from).filter((m) => /Host$|^restartMachine/.test(m))).toEqual([]);
  }, 60_000);

  it('workspace settings put back on a host that then fails its restart are reported as put back', async () => {
    const { s, deps } = await approved({ workspaces: true });
    diesOnWorkspaceRestart(s, () => hostMachine(s).image === IMAGES[NEW]);
    const waitMachine = s.fly.waitMachine.bind(s.fly);
    let failed = false;
    s.fly.waitMachine = async (...args) => {
      // The wait right after the old settings went onto the new code.
      if (!failed && hostMachine(s).image === IMAGES[NEW] && workspaceImage(s).includes('@sha256:cd') && args[3]) {
        const upgraded = s.fly.calls.some((c) => c.method === 'restartMachine');
        if (upgraded) throw ((failed = true), new Error('the host did not start'));
      }
      return waitMachine(...args);
    };
    await expect(upgrade({ ...deps, startWaitS: 1 }, { release: NEW })).rejects.toThrow(/back on 0\.1\.392 and running\. New cloud workspaces use 0\.1\.392 again\./);
    expect(failed).toBe(true);
    expect(readMacCloudState(s.dir).stack).toMatchObject({ workspacesRelease: OLD, workspacesImage: expect.stringContaining('@sha256:cd') });
    expect(readMacCloudState(s.dir).stack!.upgrade).toBeUndefined();
  }, 60_000);

  it('recovers a host an unfinished upgrade left stopped, though a deliberately stopped one is left alone', async () => {
    const { s, deps } = await diedMidSwitch();
    s.fly.crashHost('matt-host');
    hostMachine(s).state = 'stopped';
    expect(await upgrade(deps, { release: NEW })).toMatchObject({ host: 'upgraded' });
    expect(s.out).toContain('The cloud host is stopped and an upgrade did not finish on it: carrying on.');
    expect(hostMachine(s)).toMatchObject({ state: 'started', image: IMAGES[NEW] });
    expect(running(s).binding).toBe('bound');
    expect(readMacCloudState(s.dir).stack!.upgrade).toBeUndefined();
  }, 60_000);

  it('deploy on a newer stack.toml names the upgrade command and moves neither the host nor the workspaces', async () => {
    const { s, deps } = await approved({ workspaces: true });
    writeFileSync(stackConfigPath(s.dir), readFileSync(stackConfigPath(s.dir), 'utf8').replace(OLD, NEW));
    const from = s.fly.calls.length;
    await deploy(deps, { waitForApprovalMs: 0, workspaces: true });
    expect(s.out).toContain(`Your cloud host runs release ${OLD}; stack.toml asks for ${NEW}. Its code was not changed: run sideboard cloud upgrade.`);
    expect(s.out).toContain('Cloud workspaces were left as they are too: run sideboard cloud upgrade.');
    expect(calls(s, from).filter((m) => /Host$|^restartMachine|^setSecrets|^create/.test(m))).toEqual([]);
  }, 60_000);
});

describe('upgrade’s running-turns check, against a real cloud host’s own disk', () => {
  it('names the workspace whose turn runs, and nothing once it has ended', async () => {
    const cloud = await startCloudStack();
    let ws: Awaited<ReturnType<typeof startWorkspaces>> | null = null;
    try {
      const { mac } = await approveAsOwner(cloud, []);
      ws = await startWorkspaces(cloud);
      const check = () => JSON.parse(execFileSync(process.execPath, ['-e', BUSY_SCRIPT, join(cloud.dataDir)], { encoding: 'utf8' })) as unknown[];
      const a = await ws.machine({ project: '/a', harness: ws.recorder(1500) });
      a.start();
      await until(() => a.host.connected, 5000, 'connected');
      expect(check()).toEqual([]);
      await workspaceOp(mac, a.workspaceId, 'send', { chatId: 'c1', text: 'hold' });
      await until(() => check().length > 0, 5000, 'the running turn is on disk');
      expect(check()).toEqual([{ title: 'Test workspace', turns: 1, creating: false }]);
      await until(() => check().length === 0, 10_000, 'the ended turn is on disk');
    } finally {
      await ws?.close();
      await cloud.close();
    }
  }, 40_000);
});

describe('what upgrade reads and writes', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const temp = () => {
    const d = mkdtempSync(join(tmpdir(), 'cloud-upgrade-'));
    dirs.push(d);
    return d;
  };

  /** The layout `pnpm deploy --prod` makes, with the long store path it puts core under. */
  it('the release of a bundle made by tar, in either long-name format, and nothing for one that does not say', () => {
    const src = temp();
    const at = `node_modules/.pnpm/@sideboard-ai+core@file+packages+core_${'peer_'.repeat(20)}/node_modules/@sideboard-ai/core`;
    mkdirSync(join(src, at), { recursive: true });
    writeFileSync(join(src, at, 'package.json'), JSON.stringify({ name: '@sideboard-ai/core', version: '0.1.390' }));
    const tar = (...args: string[]) => execFileSync('tar', [...args, '-czf', '-', '-C', src, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
    for (const bytes of [tar(), tar('--format=pax')]) {
      expect(bundleRelease(bytes)).toBe('0.1.390');
      expect(() => refuseOtherRelease('host', bytes, '0.1.390')).not.toThrow();
      expect(() => refuseOtherRelease('host', bytes, NEW)).toThrow('The host bundle was built from release 0.1.390, not 0.1.393.');
    }
    expect([bundleRelease(Buffer.from('not an archive')), bundleRelease(execFileSync('tar', ['-czf', '-', '-T', '/dev/null']))]).toEqual([null, null]);
  });

  it('setStackRelease moves only the release line', () => {
    const dir = temp();
    writeStackConfig(defaultStackConfig({ name: 'matt', release: OLD, org: 'sideboard-stack', provider: 'machines' }), dir);
    const before = readFileSync(stackConfigPath(dir), 'utf8');
    setStackRelease(NEW, dir);
    expect(readFileSync(stackConfigPath(dir), 'utf8')).toBe(before.replace(`"${OLD}"`, `"${NEW}"`));
    expect(readStackConfig(dir)!.release).toBe(NEW);
  });

  // Raising STACK_PROTOCOL means naming the release that first ships it: `upgrade` warns about older workspaces by it.
  it('the release that first spoke this protocol is recorded beside it', () => {
    expect([STACK_PROTOCOL, STACK_PROTOCOL_SINCE]).toEqual([9, '0.1.400']);
  });
});
