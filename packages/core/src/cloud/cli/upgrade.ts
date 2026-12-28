import { refuseOtherRelease } from '../bundle-release.js';
import { hostAppName, stackNetworkName, type HostCode } from '../fly/fly-api.js';
import { pairingCode } from '../keys.js';
import { readMacCloudState } from '../mac-state.js';
import type { StackConfig } from '../stack-config.js';
import { STACK_PROTOCOL_SINCE } from '../workspace/wire.js';
import { checkRelay, convergeMachine, convergeStackWorkspaces, hostMachine, readIdentityKey, requireConfig, HOST_START_WAIT_S, type CloudCliDeps } from './deploy.js';
import { Busy, canRestoreWorkspaces, comeBack, hostDown, msg, notePending, noteWorkspacesRelease, pendingUpgrade, recordRelease, refuseIfBusy, relayRow, spritesState, wayBack, workspacesCurrent, UPGRADE_COMMAND, type Host, type Pending } from './upgrade-restart.js';

/**
 * `sideboard cloud upgrade` (docs/system/self-hosted-cloud.md §9.3): move a cloud host that exists to another
 * release. The host keeps its disk, secrets and env, so its identity key, vault, owner binding, device id and
 * data stay, and nothing is approved again. In order:
 *
 * 1. Refuse while a cloud turn runs (`--force` goes ahead and says what stops).
 * 2. Put the new code beside what runs (`stageHost`), then restart on it (`switchHost`).
 * 3. Record the release in stack.toml, then give new workspaces the release's template or image.
 *
 * Every step that restarts the host asks about running turns right before it, and the upgrade is not done until
 * the host is back on the relay after the last restart. Until then it stays recorded on this Mac
 * (`stack.upgrade`) with what ran before: a host that does not come back is put back (upgrade-restart.ts), and
 * a run that died part-way is finished by the next one. No snapshot or checkpoint is taken: it would hold the
 * vault (§21.24, §25.1).
 */

const RELEASE_RE = /^\d+\.\d+\.\d+$/;
/** How long a host that should already be serving is given to show it before it is restarted. */
const SERVING_WAIT_S = 30;

export function compareReleases(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

/** Whether `deploy --workspaces` has run: only then is there a template or image to move. */
function hasWorkspaces(deps: CloudCliDeps, config: StackConfig): boolean {
  if (config.workspaces.provider !== 'sprites') return Boolean(readMacCloudState(deps.dir).stack?.flyToken);
  const s = spritesState(deps);
  return Boolean(s.root || s.deployedFor);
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
  // A host someone stopped is left stopped. One an unfinished upgrade left down is what this command recovers.
  if (machine.state !== 'started') {
    if (!pendingUpgrade(deps)) throw new Error(`The cloud host is ${machine.state}, so nothing was changed. Run sideboard cloud status.`);
    deps.out(`The cloud host is ${machine.state} and an upgrade did not finish on it: carrying on.`);
  }
  if (!(await relayRow(deps, state.relay.deviceId))) throw new Error(`Your relay no longer lists this cloud host. ${gone}`);
  return { host: { app, id: machine.id, deviceId: state.relay.deviceId }, running: { image: machine.image, release: machine.metadata['sideboard-release'] ?? '' } };
}

export type UpgradeResult = { release: string; host: 'upgraded' | 'current'; workspaces: boolean };

/** The host did not come back from a restart. */
class HostDown extends Error {}

export async function upgrade(deps: CloudCliDeps, opts: { release: string; force?: boolean }): Promise<UpgradeResult> {
  const base = requireConfig(deps);
  const release = opts.release;
  const force = Boolean(opts.force);
  if (!RELEASE_RE.test(release)) throw new Error(`Not a release version: ${release}`);
  await checkRelay(deps);
  const { host, running } = await findHost(deps, base);
  if (running.release && compareReleases(release, running.release) < 0) {
    throw new Error(`The cloud host runs ${running.release}, newer than ${release}. Downgrading is not supported, because its data may already be in the newer form. Update Sideboard (its CLI is the app's version), then upgrade.`);
  }
  const up = !(await hostDown(deps, host));
  if (up) await checkIdentity(deps, host);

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
  const said = new Set<string>();
  let kept = 'nothing was changed';
  /** A restart this run made that has not yet been seen to come back. */
  let unverified = false;
  const beforeRestart = async () => {
    await refuseIfBusy(deps, host, force, kept, said);
    unverified = true;
  };
  const guarded: CloudCliDeps = { ...deps, beforeHostRestart: beforeRestart, finishWith: UPGRADE_COMMAND };

  let serving = up && (await comeBack(deps, host, undefined, Math.min(deps.startWaitS ?? HOST_START_WAIT_S, SERVING_WAIT_S))) === null;
  let current = running;
  let pending = pendingUpgrade(deps);
  // An earlier run stopped part-way towards another build, on a host that never proved it: back to what ran first,
  // so that stays the way back.
  if (pending && pending.to.image !== image) {
    if ((pending.from.image !== pending.to.image || pending.restore) && !(pending.switched && serving)) {
      await refuseIfBusy(deps, host, force, kept, said);
      const went = await wayBack(deps, base, host, pending);
      if (!went.back) throw new Error(`${went.said} Nothing else was changed.`);
      deps.out(went.said);
      current = pending.from;
      serving = true;
    } else notePending(deps, undefined);
    pending = undefined;
  }
  const from = pending?.from ?? current;
  const record: Pending = { ...pending, from, to, switched: undefined };
  const hostDone = !(pending && !pending.switched) && current.image === image && current.release === release;
  const behind = !hostDone || !serving;

  /** This run gave new workspaces the release; recorded only once the host is seen to serve with it. */
  let moved = false;
  try {
    if (behind) {
      const stays = `the cloud host still runs ${from.release || 'what it ran'}`;
      await refuseIfBusy(deps, host, force, kept, said);
      if (workspaces && from.release && compareReleases(from.release, STACK_PROTOCOL_SINCE) < 0) {
        deps.out(`Cloud workspaces that already exist were made before ${STACK_PROTOCOL_SINCE} and speak an older protocol: the new host turns them away, and any turn still running in one is stopped. Their disks are kept.`);
      }
      // A secrets change an earlier run could not finish; a host that is not serving gets it from the switch.
      if (serving) await convergeMachine(guarded, base);
      deps.out(`Putting ${release} on the cloud host. It keeps serving until the switch.`);
      await deps.fly.stageHost(host.app, host.id, to).catch((err: unknown) => {
        throw new Error(`${msg(err)}\nNothing was switched: ${stays}.`);
      });
      kept = `${stays}; the new release is staged beside it`;
      await beforeRestart();
      notePending(deps, record);
      deps.out(`Restarting the cloud host on ${release}…`);
      let problem: string | null;
      try {
        problem = await comeBack(deps, host, await deps.fly.switchHost(host.app, host.id, to));
      } catch (err) {
        problem = msg(err);
      }
      if (problem) throw new HostDown(problem);
      unverified = false;
      await checkIdentity(deps, host);
      notePending(deps, { ...record, switched: true });
    } else {
      deps.out(`Your cloud host already runs ${release}.`);
      await convergeMachine(guarded, base);
    }
    recordRelease(deps, host, to);

    if (workspaces && !workspacesCurrent(deps, config)) {
      const later = `new cloud workspaces still use the old release until you run sideboard cloud upgrade again`;
      kept = `${later} (the cloud host already runs ${release})`;
      // This step restarts the host again (its tokens and settings), so it is recorded and checked like the switch.
      notePending(deps, { ...record, switched: true, workspaces: true, restore: record.restore ?? canRestoreWorkspaces(deps, base, from, to) });
      await convergeStackWorkspaces(guarded, config).catch((err: unknown) => {
        if (err instanceof Busy) throw err;
        throw new Error(`${msg(err)}\nThe cloud host runs ${release}. ${later.replace(/^n/, 'N')}.`);
      });
      moved = true;
    } else if (workspaces && behind && running.release === release && config.workspaces.provider === 'sprites') {
      deps.out(`The workspace template for ${release} is already built, so it stays as it is.`);
    }

    if (unverified) {
      const problem = await comeBack(deps, host);
      if (problem) throw new HostDown(problem);
    }
    if (moved) noteWorkspacesRelease(deps, release);
  } catch (err) {
    const down = err instanceof HostDown ? err.message : unverified ? await comeBack(deps, host) : null;
    if (!down) throw err;
    const went = await wayBack(deps, base, host, pendingUpgrade(deps) ?? record);
    throw new Error(`The cloud host did not come up on ${release}: ${down}. ${went.said}`);
  }
  notePending(deps, undefined);

  deps.out(`Your cloud host runs ${release}: the same disk, keys, approval and workspaces.`);
  if (behind) deps.out('Keep Sideboard open on this Mac: the restarted host serves, and renews your workspaces, only once one of your devices has checked it.');
  if (workspaces) deps.out(`Cloud workspaces made before this keep the release they were made with; new ones use ${release}.`);
  return { release, host: behind ? 'upgraded' : 'current', workspaces };
}
