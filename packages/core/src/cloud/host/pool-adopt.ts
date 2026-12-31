import { isCloudHarnessId, type CloudHarnessId } from '../harnesses.js';
import type { WorkspaceKind } from '../workspace/wire.js';
import type { Autonomy } from '../../types/thread.js';
import { LABELS } from '../fly/fly-workspaces.js';
import { hasNoCheckout, isWorkspaceId, isWorkspaceKind } from '../workspace/wire.js';
import type { WorkspacePoolManager } from './host-pool.js';

/**
 * Re-adoption after `deploy --recover` (docs/system/self-hosted-cloud.md
 * §18.5 step 6). The CLI, under the person's Fly login, decides which
 * machines a new host takes over: those in the verified inventory, or one the
 * person adopts by hand after an unavailable or diverged result. It gives each
 * one a new pinned host key and machine token through the Machines API
 * `files`, and hands this host the list in `SIDEBOARD_CLOUD_ADOPT` (machine
 * env, no secrets: the token's hash only). Nothing else is adopted: a machine
 * this host has no row for stays a stranger, whatever its labels say.
 */

export const ADOPT_ENV = 'SIDEBOARD_CLOUD_ADOPT';

export type RecoveryResult = 'verified' | 'unavailable' | 'diverged';

export type AdoptEntry = {
  machineId: string;
  workspaceId: string;
  project: string;
  repo: string;
  branch: string;
  /** From the machine's label: the mode its workspace was made with, for a later recovery. */
  autonomy?: Autonomy;
  /** From the machine's label (H0): which harness its chats run. */
  harness?: CloudHarnessId;
  /** From the machine's label: a kind of its own (§26.6). */
  kind?: WorkspaceKind;
  volumeId: string | null;
  opId: string | null;
  tokenHash: string;
  /** `inventory`: in the verified chain's machine inventory. `person`: adopted by hand, one machine at a time. */
  by: 'inventory' | 'person';
};

/** `pending`: `deploy --recover` has not finished step 6; the pool admits nothing until it has (S2d review 3). */
export type AdoptList = { result: RecoveryResult; bundleHash: string; machines: AdoptEntry[]; pending?: boolean };

const str = (x: unknown, max = 400) => (typeof x === 'string' && x.length <= max ? x : null);

export function parseAdoptEnv(raw: string | undefined): AdoptList | null {
  if (!raw?.trim()) return null;
  const v = JSON.parse(raw) as Partial<AdoptList>;
  const result = v.result === 'verified' || v.result === 'unavailable' || v.result === 'diverged' ? v.result : null;
  if (!result || !str(v.bundleHash) || !Array.isArray(v.machines)) throw new Error(`${ADOPT_ENV} is not an adoption list`);
  const machines: AdoptEntry[] = [];
  for (const m of v.machines as Partial<AdoptEntry>[]) {
    const machineId = str(m.machineId, 64);
    const workspaceId = str(m.workspaceId, 128);
    const tokenHash = str(m.tokenHash, 100);
    const by = m.by === 'inventory' || m.by === 'person' ? m.by : null;
    if (!machineId || !workspaceId || !isWorkspaceId(workspaceId) || !tokenHash || !by) throw new Error(`${ADOPT_ENV}: a machine entry is malformed`);
    // An automatic adoption needs a verified chain (§18.5): anything else is by hand.
    if (by === 'inventory' && result !== 'verified') throw new Error(`${ADOPT_ENV}: only a verified recovery adopts from the inventory`);
    machines.push({ machineId, workspaceId, project: str(m.project) ?? '', repo: str(m.repo) ?? '', branch: str(m.branch) ?? '', ...(m.autonomy === 'full' || m.autonomy === 'default' ? { autonomy: m.autonomy } : {}), ...(isCloudHarnessId(m.harness) ? { harness: m.harness } : {}), ...(isWorkspaceKind(m.kind) ? { kind: m.kind } : {}), volumeId: str(m.volumeId, 64), opId: str(m.opId, 128), tokenHash, by });
  }
  return { result, bundleHash: v.bundleHash!, machines, ...(v.pending === true ? { pending: true } : {}) };
}

/**
 * Rows for the listed machines, checked against Fly's labels, before the pool
 * reconciles. Idempotent across restarts. A listed machine this host already
 * adopted takes the listed token hash: a retried adoption installs a new token
 * on the machine and its hash here together (S2d review 5).
 */
export async function adoptMachines(pool: WorkspacePoolManager, list: AdoptList | null): Promise<'pending' | 'done'> {
  if (!list) return 'done';
  const host = pool.host;
  const fly = list.machines.length > 0 ? await pool.fly.listMachines(pool.config.app) : [];
  for (const a of list.machines) {
    const have = host.machines.byMachine(a.machineId);
    if (have && have.workspaceId === a.workspaceId) {
      if (have.tokenHash !== a.tokenHash) {
        host.machines.update(a.workspaceId, { tokenHash: a.tokenHash });
        host.audit('adopt-token-replaced', { workspace: a.workspaceId, machine: a.machineId, result: list.result });
      }
      continue;
    }
    if (have || host.machines.byWorkspace(a.workspaceId)) continue;
    const m = fly.find((x) => x.id === a.machineId);
    if (!m || m.metadata[LABELS.stack] !== pool.config.stack || m.metadata[LABELS.workspace] !== a.workspaceId) {
      host.audit('adopt-refused', { machine: a.machineId, workspace: a.workspaceId, result: list.result, reason: m ? 'labels differ' : 'no such machine' });
      continue;
    }
    const labelled = m.metadata[LABELS.kind];
    const kind = isWorkspaceKind(labelled) ? labelled : a.kind;
    host.machines.upsert({
      machineId: m.id,
      workspaceId: a.workspaceId,
      project: a.project,
      address: null,
      tokenHash: a.tokenHash,
      repo: a.repo,
      branch: a.branch,
      ...(a.autonomy ? { autonomy: a.autonomy } : {}),
      // The label is the host's own write at create; trusted only as far as the checked labels above.
      ...(isCloudHarnessId(m.metadata[LABELS.harness]) ? { harness: m.metadata[LABELS.harness] as CloudHarnessId } : a.harness ? { harness: a.harness } : {}),
      ...(kind ? { kind } : {}),
      // Its limits come back with it; the Mac path is only needed at boot, which it has had.
      ...(m.metadata[LABELS.promptAutomation] ? { promptAutomation: { id: m.metadata[LABELS.promptAutomation]!, macPath: null, sealed: m.metadata[LABELS.openRun] !== '1' } } : {}),
      title: (a.repo || (hasNoCheckout(kind) ? 'Orchestration' : 'Cloud workspace')).slice(0, 200),
      volumeId: a.volumeId,
      createdAt: pool.now(),
      createOpId: a.opId,
      state: m.state === 'started' ? 'starting' : 'stopped',
      taintMarker: null,
      lastActivity: null,
    });
    pool.noteState(m.id, m.state);
    host.appendLedger('machine', { op: 'adopt', workspace: a.workspaceId, machine: m.id, opId: a.opId ?? '', result: list.result, by: a.by, bundle: list.bundleHash });
    host.audit('machine-adopted', { workspace: a.workspaceId, machine: m.id, result: list.result, by: a.by, bundle: list.bundleHash });
  }
  if (list.pending) host.audit('pool-held-for-adoption', { machines: list.machines.length, result: list.result });
  return list.pending ? 'pending' : 'done';
}
