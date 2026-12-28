import { listRemoteCloudHosts } from '../../relay/cloud-http.js';
import type { HostCode } from '../fly/fly-api.js';
import { readMacCloudState, updateMacCloudState } from '../mac-state.js';
import { templateName } from '../sprites/naming.js';
import { setStackRelease, type StackConfig } from '../stack-config.js';
import { convergeStackWorkspaces, waitHostStarted, HOST_START_WAIT_S, type CloudCliDeps } from './deploy.js';
import { busyCloudWork, busyText } from './upgrade-busy.js';

/**
 * What `upgrade` (upgrade.ts) does around a restart of the cloud host: what it asks first, how it knows the host is
 * back, what it records on this Mac, and the way back when the host is not.
 */

export type Host = { app: string; id: string; deviceId: string };

/**
 * An upgrade that has not been seen to finish. `switched`: the host came up on `to`. `workspaces`: the cloud
 * workspaces were being moved, which restarts the host too. `restore`: their old settings can be put back.
 */
export type Pending = { from: HostCode; to: HostCode; switched?: boolean; workspaces?: boolean; restore?: boolean };

export const UPGRADE_COMMAND = 'sideboard cloud upgrade';

/** A refusal because of running turns: it already says what was and was not changed. */
export class Busy extends Error {}

export const msg = (err: unknown) => (err instanceof Error ? err.message : String(err));
const wait = (deps: CloudCliDeps, ms: number) => (deps.sleep ?? ((t) => new Promise((r) => setTimeout(r, t))))(ms);
/** How often the relay is asked whether the restarted host is back, and how many times in a row it must say so. */
const ONLINE_TICK_MS = 2000;
const ONLINE_SEEN = 3;

export const pendingUpgrade = (deps: CloudCliDeps) => readMacCloudState(deps.dir).stack?.upgrade as Pending | undefined;
export const notePending = (deps: CloudCliDeps, upgrade: Pending | undefined) => updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), upgrade } }), deps.dir);

export function recordRelease(deps: CloudCliDeps, host: Host, code: HostCode): void {
  if (!code.release) return;
  setStackRelease(code.release, deps.dir);
  updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), app: host.app, machineId: host.id, image: code.image, release: code.release } }), deps.dir);
}

export const noteWorkspacesRelease = (deps: CloudCliDeps, release: string) => updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), workspacesRelease: release } }), deps.dir);

export const spritesState = (deps: CloudCliDeps) => (readMacCloudState(deps.dir).stack?.sprites ?? {}) as { root?: string; deployedFor?: unknown; lockedAt?: number; template?: string };

/** Whether new workspaces already get this release: its template on Sprites, or a finished upgrade on Machines. */
export function workspacesCurrent(deps: CloudCliDeps, config: StackConfig): boolean {
  if (config.workspaces.provider === 'sprites') return spritesState(deps).template === templateName(config.name, config.release);
  return readMacCloudState(deps.dir).stack?.workspacesRelease === config.release;
}

/**
 * Whether the workspaces can be put back on `from`'s release if moving them leaves the host down. On Sprites only
 * when its template is the one in use: then it exists, and nothing is built from this Mac's newer bundle.
 */
export function canRestoreWorkspaces(deps: CloudCliDeps, config: StackConfig, from: HostCode, to: HostCode): boolean {
  if (!from.release || from.release === to.release) return false;
  return config.workspaces.provider !== 'sprites' || spritesState(deps).template === templateName(config.name, from.release);
}

export async function relayRow(deps: CloudCliDeps, deviceId: string) {
  const rows = await listRemoteCloudHosts({ accountToken: deps.relay.accountToken, origin: deps.relay.origin, fetchImpl: deps.relay.fetchImpl });
  return rows.find((r) => r.deviceId === deviceId) ?? null;
}

/** Whether the host's machine (on a Sprite, its `link` service) is seen in `state`. A read that failed says no. */
const seenIn = (deps: CloudCliDeps, host: Host, state: 'started' | 'stopped', seconds: number, version?: string) =>
  deps.fly.waitMachine(host.app, host.id, state, seconds, version).then(() => true, () => false);

/** Stopped for certain. A read that failed is not that, so running turns are still asked about. */
export const hostDown = async (deps: CloudCliDeps, host: Host) => !(await seenIn(deps, host, 'started', 5)) && (await seenIn(deps, host, 'stopped', 1));

/** Wait for the host's machine. A read that fails before the time is up is asked again. */
async function started(deps: CloudCliDeps, host: Host, version: string | undefined, seconds: number): Promise<void> {
  const until = Date.now() + seconds * 1000;
  try {
    await waitHostStarted(deps, host.app, host.id, version, seconds);
  } catch (err) {
    while (Date.now() < until) {
      await wait(deps, ONLINE_TICK_MS);
      if (await seenIn(deps, host, 'started', Math.max(1, Math.ceil((until - Date.now()) / 1000)), version)) return;
    }
    throw err;
  }
}

/** Why the host is not back and serving, or null when it is. */
export async function comeBack(deps: CloudCliDeps, host: Host, version?: string, seconds = deps.startWaitS ?? HOST_START_WAIT_S): Promise<string | null> {
  try {
    await started(deps, host, version, seconds);
    // A process that started is not a host that serves: it must be back on the relay, and stay there.
    const until = Date.now() + seconds * 1000;
    let seen = 0;
    while (Date.now() < until || seen > 0) {
      await wait(deps, ONLINE_TICK_MS);
      // A relay that could not be read says nothing about the host: not seen yet.
      seen = (await relayRow(deps, host.deviceId).catch(() => null))?.online ? seen + 1 : 0;
      if (seen >= ONLINE_SEEN) return null;
    }
    return 'it did not reconnect to your relay';
  } catch (err) {
    return msg(err);
  }
}

const STOPS =
  'running turns can be terminated (a workspace the restarted host turns away, and any workspace whose host stays away for 5 minutes, stops itself and everything running in it). Turns that survive lose their MCP servers and GitHub pushes until their next turn, approvals waiting on your cloud host are dropped, and a workspace still being made may have to be made again';

/**
 * Refuse, or with `force` say what stops, if a restart now would interrupt cloud work. A host that is not running
 * serves nothing a restart could interrupt, and restarting it is how its workspaces get their leases back.
 */
export async function refuseIfBusy(deps: CloudCliDeps, host: Host, force: boolean, kept: string, said: Set<string>): Promise<void> {
  if (await hostDown(deps, host)) return;
  const say = (line: string) => {
    if (!said.has(line)) deps.out(line);
    said.add(line);
  };
  let busy;
  try {
    busy = await busyCloudWork(deps, host.app, host.id);
  } catch (err) {
    if (force) return say(`Could not check for running cloud turns (${msg(err)}); going ahead (--force).`);
    throw new Busy(`Could not check for running cloud turns (${msg(err)}), so ${kept}. Run this again, or add --force to go ahead anyway.`);
  }
  if (busy.length === 0) return;
  if (force) return say(`${busyText(busy)} Going ahead (--force): ${STOPS}.`);
  throw new Busy(`${busyText(busy)} So ${kept}. Wait for it to finish, or run sideboard cloud upgrade --force: ${STOPS}.`);
}

/**
 * Back to what ran before an upgrade that did not come up: the cloud workspaces' settings first (where that step had
 * started), then the old code, so the old code's restart starts with the old settings. It does not ask about running
 * turns: the caller does for an earlier run's upgrade, and a host that just failed to come up serves none.
 */
export async function wayBack(deps: CloudCliDeps, config: StackConfig, host: Host, pending: Pending): Promise<{ back: boolean; said: string }> {
  const { from, to } = pending;
  const code = from.image !== to.image;
  const again = 'Run sideboard cloud upgrade again.';
  if (!code && !pending.restore) return { back: false, said: again };
  notePending(deps, { ...pending, switched: undefined });
  let settings = '';
  let restored = true;
  if (pending.restore) {
    // Once the old settings are written, a restart that fails on the new code changes nothing about them: the old
    // code's restart below picks them up.
    let written = false;
    let failed: unknown;
    const restoring: CloudCliDeps = { ...deps, beforeHostRestart: undefined, finishWith: UPGRADE_COMMAND, onSettingsWritten: () => void (written = true) };
    await convergeStackWorkspaces(restoring, { ...config, release: from.release }).then(() => void (written = true), (err: unknown) => void (failed = err));
    restored = written;
    if (written) noteWorkspacesRelease(deps, from.release);
    settings = written ? ` New cloud workspaces use ${from.release} again.` : ` Putting the cloud workspace settings back to ${from.release} did not finish (${msg(failed)}). ${again}`;
  }
  let problem: string | null;
  try {
    problem = await comeBack(deps, host, code ? await deps.fly.revertHost(host.app, host.id, from, to) : undefined);
  } catch (err) {
    return { back: false, said: `Putting ${from.release} back failed too (${msg(err)}). ${again}` };
  }
  if (problem) return { back: false, said: `It was put back on ${from.release}, which has not come up either (${problem}). ${again}` };
  recordRelease(deps, host, from);
  if (restored) notePending(deps, undefined);
  return { back: true, said: `The cloud host is back on ${from.release} and running.${settings}` };
}
