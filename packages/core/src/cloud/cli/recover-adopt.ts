import { isCloudHarnessId, type CloudHarnessId } from '../harnesses.js';
import { hostAppName, stackNetworkName, STACK_LABEL } from '../fly/fly-api.js';
import type { StackConfig } from '../stack-config.js';
import { LABELS, workspacesAppName, type WorkspaceFlyApi } from '../fly/fly-workspaces.js';
import { newMachineToken } from '../host/launch-bearers.js';
import type { Autonomy } from '../../types/thread.js';
import { ADOPT_ENV, parseAdoptEnv, type AdoptEntry, type AdoptList, type RecoveryResult } from '../host/pool-adopt.js';
import { readMacCloudState } from '../mac-state.js';
import { isWorkspaceKind, WORKSPACE_PATHS, type WorkspaceKind } from '../workspace/wire.js';
import { requireConfig, waitHostStarted, type CloudCliDeps } from './deploy.js';
import { readVerifiedBundle } from './recover-evidence.js';
import { saveProgress, type RecoveryProgress } from './recover-progress.js';

/**
 * `deploy --recover` step 6 (docs/system/self-hosted-cloud.md §18.5): re-adopt
 * by the result of step 2, under the person's Fly login.
 *
 * - Only a verified chain adopts, and only a machine whose **Fly id** is in
 *   its inventory for that workspace (and whose `sideboard-op` label matches
 *   the create). Labels alone never adopt: anyone with the Fly login can set
 *   them. Every other machine labelled for this stack is stopped (quarantined).
 * - The order keeps the new host's pool closed throughout: quarantine; the
 *   adoption list installed **pending** (the host makes the rows, with each
 *   new token's hash, and admits nothing); each machine's pin and token
 *   replaced through the Machines API `files`; then the list installed as
 *   done, which opens the pool.
 * - A retry mints new tokens and installs each hash with its token, in that
 *   order; the host takes the listed hash for a machine it already adopted.
 */

/**
 * Is `app` this stack's, as `deploy` and `destroy` decide it: the stack's org
 * and network, and every machine labelled for this stack. Throws when it is
 * not; false when there is no such app. Run before anything destructive
 * touches it (delete, token revoke, stop) (S2d review 2).
 */
export async function assertStackApp(deps: CloudCliDeps, config: StackConfig, app: string): Promise<boolean> {
  const found = await deps.fly.getApp(app);
  if (!found) return false;
  const machines = await deps.fly.listMachines(app);
  const ours = found.org === config.fly.org && found.network === stackNetworkName(config.name) && machines.every((m) => m.metadata[STACK_LABEL] === config.name);
  if (!ours) throw new Error(`${app} is not this stack’s (org "${found.org}", network "${found.network}", or machines labelled for another stack). Nothing was deleted, revoked or stopped; the bundle is kept.`);
  return true;
}

function workspaceFly(deps: CloudCliDeps): WorkspaceFlyApi {
  const fly = deps.fly as unknown as Partial<WorkspaceFlyApi>;
  if (typeof fly.replaceMachineFiles !== 'function' || typeof fly.stopMachine !== 'function') throw new Error('This Fly client cannot manage workspace machines.');
  return fly as WorkspaceFlyApi;
}

/** The new host's adoption list: `add` merged over what it has, then the host restarts on it. */
async function installAdoption(deps: CloudCliDeps, stack: string, add: AdoptEntry[], result: RecoveryResult, bundleHash: string, pending: boolean): Promise<void> {
  const app = hostAppName(stack);
  const host = (await deps.fly.listMachines(app)).find((m) => m.metadata[STACK_LABEL] === stack && m.state !== 'destroyed');
  if (!host) throw new Error('The new cloud host is not running.');
  const prior = parseAdoptEnv((await deps.fly.getMachineEnv(app, host.id))[ADOPT_ENV]);
  const machines = [...(prior?.machines ?? []).filter((m) => !add.some((a) => a.machineId === m.machineId)), ...add];
  const list: AdoptList = { result, bundleHash, machines, ...(pending ? { pending: true } : {}) };
  const v = await deps.fly.restartMachine(app, host.id, undefined, { [ADOPT_ENV]: JSON.stringify(list) });
  await waitHostStarted(deps, app, host.id, v);
}

export async function entryFor(fly: WorkspaceFlyApi, app: string, m: { id: string; metadata: Record<string, string> }, by: AdoptEntry['by']): Promise<{ entry: AdoptEntry; token: string }> {
  const { token, tokenHash } = newMachineToken();
  // The volume by the name pool-create gave it.
  const volumes = await fly.listVolumes(app);
  const volumeId = volumes.find((v) => v.name === `ws_${String(m.metadata[LABELS.workspace]).slice(3, 20).replace(/-/g, '_')}`.toLowerCase())?.id ?? null;
  return {
    token,
    entry: {
      machineId: m.id,
      workspaceId: m.metadata[LABELS.workspace]!,
      project: m.metadata[LABELS.project] ?? '',
      repo: m.metadata[LABELS.repo] ?? '',
      branch: m.metadata[LABELS.branch] ?? '',
      ...(isWorkspaceKind(m.metadata[LABELS.kind]) ? { kind: m.metadata[LABELS.kind] as WorkspaceKind } : {}),
      ...(isCloudHarnessId(m.metadata[LABELS.harness]) ? { harness: m.metadata[LABELS.harness] as CloudHarnessId } : {}),
      ...(m.metadata[LABELS.autonomy] === 'full' || m.metadata[LABELS.autonomy] === 'default' ? { autonomy: m.metadata[LABELS.autonomy] as Autonomy } : {}),
      volumeId,
      opId: m.metadata[LABELS.op] ?? null,
      tokenHash,
      by,
    },
  };
}

const pinFiles = (hostKey: string, token: string) => [
  { guestPath: WORKSPACE_PATHS.hostKey, rawValue: `${hostKey}\n` },
  { guestPath: WORKSPACE_PATHS.machineToken, rawValue: `${token}\n` },
];

async function adoptSet(deps: CloudCliDeps, stack: string, adopt: { entry: AdoptEntry; token: string }[], progress: RecoveryProgress, newKey: string): Promise<void> {
  const fly = workspaceFly(deps);
  const app = workspacesAppName(stack);
  // Hashes first (pool still closed), so a machine that restarts on its new token is known when it connects.
  await installAdoption(deps, stack, adopt.map((a) => a.entry), progress.result, progress.bundleHash, true);
  for (const a of adopt) await fly.replaceMachineFiles(app, a.entry.machineId, pinFiles(newKey, a.token));
  await installAdoption(deps, stack, [], progress.result, progress.bundleHash, false);
}

/** Step 6: adopt the verified inventory by machine id; quarantine every other machine labelled for this stack. */
export async function adoptFromBundle(deps: CloudCliDeps, progress: RecoveryProgress): Promise<{ adopted: string[]; quarantined: string[] }> {
  const config = requireConfig(deps);
  const bundle = readVerifiedBundle(progress);
  const newKey = readMacCloudState(deps.dir).execKey;
  if (!newKey) throw new Error('This Mac has not read the new host’s key yet. Run sideboard cloud deploy --recover again.');
  const fly = workspaceFly(deps);
  const app = workspacesAppName(config.name);
  await assertStackApp(deps, config, app);
  const verified = progress.result === 'verified';
  const inventory = new Map(bundle.verification.inventory.map((i) => [i.workspaceId, i]));
  const machines = (await fly.listMachines(app)).filter((m) => m.metadata[LABELS.stack] === config.name && m.metadata[LABELS.role] === 'workspace' && m.state !== 'destroyed');
  const adopt: { entry: AdoptEntry; token: string }[] = [];
  const quarantined: string[] = [];
  for (const m of machines) {
    const item = inventory.get(m.metadata[LABELS.workspace] ?? '');
    const known = verified && item !== undefined && item.machines.includes(m.id) && (item.opId === null || item.opId === m.metadata[LABELS.op]);
    if (known) adopt.push(await entryFor(fly, app, m, 'inventory'));
    else {
      if (m.state !== 'stopped') await fly.stopMachine(app, m.id);
      quarantined.push(m.id);
    }
  }
  await adoptSet(deps, config.name, adopt, progress, newKey);
  const adopted = adopt.map((a) => a.entry.machineId);
  progress.adoption = { adopted, quarantined, byHand: progress.adoption?.byHand ?? [] };
  saveProgress(progress);
  deps.out(`Re-adopted ${adopted.length} workspace machine(s); quarantined ${quarantined.length}${quarantined.length ? ` (stopped: ${quarantined.join(', ')})` : ''}.`);
  if (quarantined.length > 0) deps.out('Review each quarantined machine (labels, volume, creation time) and adopt it with sideboard cloud deploy --recover --adopt <machine id>.');
  return { adopted, quarantined };
}

/** The person adopts one quarantined machine, after any result. The host audits it with the result and `by: person`. */
export async function adoptOneByHand(deps: CloudCliDeps, progress: RecoveryProgress, machineId: string): Promise<void> {
  const config = requireConfig(deps);
  const newKey = readMacCloudState(deps.dir).execKey;
  if (!newKey || !progress.steps.deployed) throw new Error('The new cloud host is not approved yet. Run sideboard cloud deploy --recover first.');
  readVerifiedBundle(progress);
  const fly = workspaceFly(deps);
  const app = workspacesAppName(config.name);
  await assertStackApp(deps, config, app);
  const m = (await fly.listMachines(app)).find((x) => x.id === machineId);
  if (!m || m.metadata[LABELS.stack] !== config.name || m.metadata[LABELS.role] !== 'workspace' || !m.metadata[LABELS.workspace]) throw new Error(`${machineId} is not a workspace machine of this stack.`);
  const a = await entryFor(fly, app, m, 'person');
  await adoptSet(deps, config.name, [a], progress, newKey);
  if (m.state !== 'started') await fly.startMachine(app, machineId);
  const prior = progress.adoption ?? { adopted: [], quarantined: [], byHand: [] };
  progress.adoption = { ...prior, quarantined: prior.quarantined.filter((id) => id !== machineId), byHand: [...prior.byHand.filter((id) => id !== machineId), machineId] };
  saveProgress(progress);
  deps.out(`Adopted ${machineId} by hand (recovery result: ${progress.result}).`);
}
