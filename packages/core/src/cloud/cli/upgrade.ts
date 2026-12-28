import { listRemoteCloudHosts } from '../../relay/cloud-http.js';
import { refuseOtherRelease } from '../bundle-release.js';
import { hostAppName, stackNetworkName, type HostCode } from '../fly/fly-api.js';
import { pairingCode } from '../keys.js';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { templateName } from '../sprites/naming.js';
import { setStackRelease, type StackConfig } from '../stack-config.js';
import { STACK_PROTOCOL_SINCE } from '../workspace/wire.js';
import { checkRelay, convergeMachine, convergeStackWorkspaces, hostMachine, readIdentityKey, requireConfig, waitHostStarted, HOST_START_WAIT_S, type CloudCliDeps } from './deploy.js';
import { busyCloudWork, busyText } from './upgrade-busy.js';

/**
 * `sideboard cloud upgrade` (docs/system/self-hosted-cloud.md §9.3): move a cloud host that exists to another
 * release. The host keeps its disk, secrets and env, so its identity key, vault, owner binding, device id and
 * data stay, and nothing is approved again. In order:
 *
 * 1. Refuse while a cloud turn runs (`--force` goes ahead and says what stops).
 * 2. Put the new code beside what runs (`stageHost`), then check for turns again.
 * 3. Restart on it (`switchHost`). If it does not come back, restart on the old code (`revertHost`).
 * 4. Record the release in stack.toml, then give new workspaces the release's template or image.
 *
 * The switch is recorded on this Mac before it starts (`stack.upgrade`), so a run that died part-way is redone
 * by the next one, which still knows what ran before. No snapshot or checkpoint is taken: it would hold the
 * vault (§21.24, §25.1).
 */

type Pending = { from: HostCode; to: HostCode };

const RELEASE_RE = /^\d+\.\d+\.\d+$/;
const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const wait = (deps: CloudCliDeps, ms: number) => (deps.sleep ?? ((t) => new Promise((r) => setTimeout(r, t))))(ms);
/** How often the relay is asked whether the restarted host is back, and how many times in a row it must say so. */
const ONLINE_TICK_MS = 2000;
const ONLINE_SEEN = 3;

export function compareReleases(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

const pendingUpgrade = (deps: CloudCliDeps) => readMacCloudState(deps.dir).stack?.upgrade as Pending | undefined;
const notePending = (deps: CloudCliDeps, upgrade: Pending | undefined) => updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), upgrade } }), deps.dir);

type SpritesState = { root?: string; deployedFor?: unknown; lockedAt?: number; template?: string };
const spritesState = (deps: CloudCliDeps) => (readMacCloudState(deps.dir).stack?.sprites ?? {}) as SpritesState;

/** Whether `deploy --workspaces` has run: only then is there a template or image to move. */
function hasWorkspaces(deps: CloudCliDeps, config: StackConfig): boolean {
  if (config.workspaces.provider !== 'sprites') return Boolean(readMacCloudState(deps.dir).stack?.flyToken);
  const s = spritesState(deps);
  return Boolean(s.root || s.deployedFor);
}

/** Whether new workspaces already get this release: its template on Sprites, or a finished upgrade on Machines. */
function workspacesCurrent(deps: CloudCliDeps, config: StackConfig): boolean {
  if (config.workspaces.provider === 'sprites') return spritesState(deps).template === templateName(config.name, config.release);
  return readMacCloudState(deps.dir).stack?.workspacesRelease === config.release;
}

async function relayRow(deps: CloudCliDeps, deviceId: string) {
  const rows = await listRemoteCloudHosts({ accountToken: deps.relay.accountToken, origin: deps.relay.origin, fetchImpl: deps.relay.fetchImpl });
  return rows.find((r) => r.deviceId === deviceId) ?? null;
}

type Host = { app: string; id: string; deviceId: string };

/** Why the restarted host is not back, or null when it is. */
async function comeBack(deps: CloudCliDeps, host: Host, version: string | undefined): Promise<string | null> {
  const seconds = deps.startWaitS ?? HOST_START_WAIT_S;
  try {
    await waitHostStarted(deps, host.app, host.id, version, seconds);
    // A process that started is not a host that serves: it must be back on the relay, and stay there.
    const until = Date.now() + seconds * 1000;
    let seen = 0;
    while (Date.now() < until || seen > 0) {
      await wait(deps, ONLINE_TICK_MS);
      seen = (await relayRow(deps, host.deviceId))?.online ? seen + 1 : 0;
      if (seen >= ONLINE_SEEN) return null;
    }
    return 'it did not reconnect to your relay';
  } catch (err) {
    return msg(err);
  }
}

/** Restart on the code that ran before, and say how that went. */
async function goBack(deps: CloudCliDeps, host: Host, { from, to }: Pending): Promise<string> {
  try {
    const still = await comeBack(deps, host, await deps.fly.revertHost(host.app, host.id, from, to));
    if (still) return `It was put back on ${from.release}, which has not come up either (${still}). Run sideboard cloud upgrade again.`;
    notePending(deps, undefined);
    return `The cloud host is back on ${from.release} and running.`;
  } catch (err) {
    return `Putting ${from.release} back failed too (${msg(err)}). Run sideboard cloud upgrade again.`;
  }
}

async function refuseIfBusy(deps: CloudCliDeps, host: Host, force: boolean, kept: string): Promise<void> {
  let busy;
  try {
    busy = await busyCloudWork(deps, host.app, host.id);
  } catch (err) {
    if (force) return void deps.out(`Could not check for running cloud turns (${msg(err)}); going ahead (--force).`);
    throw new Error(`Could not check for running cloud turns (${msg(err)}), so ${kept}. Run this again, or add --force to go ahead anyway.`);
  }
  if (busy.length === 0) return;
  const stops = 'turns keep running through the restart, but their MCP servers and GitHub pushes fail until their next turn, approvals waiting on your cloud host are dropped, and a workspace still being made may have to be made again';
  if (force) return void deps.out(`${busyText(busy)} Going ahead (--force): ${stops}.`);
  throw new Error(`${busyText(busy)} So ${kept}. Wait for it to finish, or run sideboard cloud upgrade --force: ${stops}.`);
}

async function checkIdentity(deps: CloudCliDeps, host: Host): Promise<void> {
  const key = await readIdentityKey(deps, host.app, host.id);
  const pinned = readMacCloudState(deps.dir).execKey;
  if (pinned && pinned !== key) throw new Error(`The cloud host identity key changed (${pairingCode(pinned)} → ${pairingCode(key)}). Do not use it; run sideboard cloud status and look into it.`);
}

/** The host this Mac may upgrade, or why not. Nothing is changed. */
async function findHost(deps: CloudCliDeps, config: StackConfig): Promise<{ host: Host; running: HostCode }> {
  const app = hostAppName(config.name);
  const existing = await deps.fly.getApp(app);
  if (!existing) throw new Error('There is no cloud host to upgrade. Run sideboard cloud deploy.');
  if (existing.network !== stackNetworkName(config.name) || existing.org !== config.fly.org) {
    throw new Error(`${app} exists in org "${existing.org}" on network "${existing.network}", not this stack's. Nothing was changed.`);
  }
  const state = readMacCloudState(deps.dir);
  const gone = 'Locking a cloud is final: run sideboard cloud destroy, then deploy again.';
  if (spritesState(deps).lockedAt) throw new Error(`This cloud is locked. ${gone}`);
  if (!state.ownerBound || !state.relay?.deviceId) throw new Error('This Mac has not approved this cloud host. Run sideboard cloud deploy and approve it, then upgrade.');
  const machine = await hostMachine(deps, config);
  if (!machine) throw new Error('The cloud host has no installed release. Run sideboard cloud deploy.');
  if (machine.state !== 'started') throw new Error(`The cloud host is ${machine.state}, so nothing was changed. Run sideboard cloud status.`);
  if (!(await relayRow(deps, state.relay.deviceId))) throw new Error(`Your relay no longer lists this cloud host. ${gone}`);
  return { host: { app, id: machine.id, deviceId: state.relay.deviceId }, running: { image: machine.image, release: machine.metadata['sideboard-release'] ?? '' } };
}

export type UpgradeResult = { release: string; host: 'upgraded' | 'current'; workspaces: boolean };

export async function upgrade(deps: CloudCliDeps, opts: { release: string; force?: boolean }): Promise<UpgradeResult> {
  const base = requireConfig(deps);
  const release = opts.release;
  const force = Boolean(opts.force);
  if (!RELEASE_RE.test(release)) throw new Error(`Not a release version: ${release}`);
  await checkRelay(deps);
  const found = await findHost(deps, base);
  const { host } = found;
  let { running } = found;
  if (running.release && compareReleases(release, running.release) < 0) {
    throw new Error(`The cloud host runs ${running.release}, newer than ${release}. Downgrading is not supported, because its data may already be in the newer form. Update Sideboard (its CLI is the app's version), then upgrade.`);
  }
  await checkIdentity(deps, host);

  // Everything the release needs is in hand before anything changes.
  const config: StackConfig = { ...base, release };
  const image = await deps.resolveImage(release);
  if (!/@sha256:[0-9a-f]{64}$/.test(image)) throw new Error(`The image for ${release} is not pinned by digest.`);
  const workspaces = hasWorkspaces(deps, config);
  if (workspaces && config.workspaces.provider === 'sprites' && !workspacesCurrent(deps, config)) {
    if (!deps.sprites) throw new Error('Cloud workspaces on Sprites need the Sprites setup on this Mac.');
    refuseOtherRelease('workspace', await deps.sprites.bundle(release), release);
  }

  const to: HostCode = { image, release };
  let pending = pendingUpgrade(deps);
  // A run that stopped mid-switch to another release than this one: back to what ran first, so it stays the way back.
  if (pending && pending.to.image !== image) {
    const said = await goBack(deps, host, pending);
    if (pendingUpgrade(deps)) throw new Error(`${said} Nothing else was changed.`);
    deps.out(said);
    running = pending.from;
    pending = undefined;
  }
  const from = pending?.from ?? running;
  const up = () => deps.fly.waitMachine(host.app, host.id, 'started', 5).then(() => true, () => false);
  const behind = Boolean(pending) || running.image !== image || running.release !== release || !(await up());

  if (behind) {
    const stays = `the cloud host still runs ${from.release || 'what it ran'}`;
    await refuseIfBusy(deps, host, force, 'nothing was changed');
    if (workspaces && from.release && compareReleases(from.release, STACK_PROTOCOL_SINCE) < 0) {
      deps.out(`Cloud workspaces that already exist were made before ${STACK_PROTOCOL_SINCE} and speak an older protocol: the new host turns them away. Their disks are kept.`);
    }
    // A secrets change an earlier run could not finish.
    await convergeMachine(deps, base);
    deps.out(`Putting ${release} on the cloud host. It keeps serving until the switch.`);
    await deps.fly.stageHost(host.app, host.id, to).catch((err: unknown) => {
      throw new Error(`${msg(err)}\nNothing was switched: ${stays}.`);
    });
    await refuseIfBusy(deps, host, force, `${stays}; the new release is staged beside it`);
    notePending(deps, { from, to });
    deps.out(`Restarting the cloud host on ${release}…`);
    let problem: string | null;
    try {
      problem = await comeBack(deps, host, await deps.fly.switchHost(host.app, host.id, to));
    } catch (err) {
      problem = msg(err);
    }
    if (problem) {
      // Nothing to go back to when this run only restarted the release that was already there.
      const after = from.image === to.image ? 'Run sideboard cloud upgrade again.' : await goBack(deps, host, { from, to });
      throw new Error(`The cloud host did not come up on ${release}: ${problem}. ${after}`);
    }
    await checkIdentity(deps, host);
    notePending(deps, undefined);
  } else {
    deps.out(`Your cloud host already runs ${release}.`);
    await convergeMachine(deps, base);
  }
  setStackRelease(release, deps.dir);
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), app: host.app, machineId: host.id, image, release } }), deps.dir);

  if (workspaces && !workspacesCurrent(deps, config)) {
    const later = `The cloud host runs ${release}. New cloud workspaces still use the old release until you run sideboard cloud upgrade again`;
    // This step restarts the host once more (its tokens and settings), so the same rule applies.
    await refuseIfBusy(deps, host, force, `new cloud workspaces still use the old release until you run sideboard cloud upgrade again (the cloud host already runs ${release})`);
    await convergeStackWorkspaces(deps, config).catch((err: unknown) => {
      throw new Error(`${msg(err)}\n${later}.`);
    });
    updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), workspacesRelease: release } }), deps.dir);
  } else if (workspaces && behind && running.release === release && config.workspaces.provider === 'sprites') {
    deps.out(`The workspace template for ${release} is already built, so it stays as it is.`);
  }

  deps.out(`Your cloud host runs ${release}: the same disk, keys, approval and workspaces.`);
  if (behind) deps.out('Keep Sideboard open on this Mac: the restarted host waits for one of your devices to check it before it serves.');
  if (workspaces) deps.out(`Cloud workspaces made before this keep the release they were made with; new ones use ${release}.`);
  return { release, host: behind ? 'upgraded' : 'current', workspaces };
}
