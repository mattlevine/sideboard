import { LABELS } from '../fly/fly-workspaces.js';
import { isWorkspaceId } from '../workspace/wire.js';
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
  volumeId: string | null;
  opId: string | null;
  tokenHash: string;
  /** `inventory`: in the verified chain's machine inventory. `person`: adopted by hand, one machine at a time. */
  by: 'inventory' | 'person';
};

export type AdoptList = { result: RecoveryResult; bundleHash: string; machines: AdoptEntry[] };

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
    machines.push({ machineId, workspaceId, project: str(m.project) ?? '', repo: str(m.repo) ?? '', branch: str(m.branch) ?? '', volumeId: str(m.volumeId, 64), opId: str(m.opId, 128), tokenHash, by });
  }
  return { result, bundleHash: v.bundleHash!, machines };
}

/** Rows for the listed machines, checked against Fly's labels, before the pool reconciles. Idempotent across restarts. */
export async function adoptMachines(pool: WorkspacePoolManager, list: AdoptList | null): Promise<void> {
  if (!list || list.machines.length === 0) return;
  const host = pool.host;
  const fly = await pool.fly.listMachines(pool.config.app);
  for (const a of list.machines) {
    if (host.machines.byWorkspace(a.workspaceId) || host.machines.byMachine(a.machineId)) continue;
    const m = fly.find((x) => x.id === a.machineId);
    if (!m || m.metadata[LABELS.stack] !== pool.config.stack || m.metadata[LABELS.workspace] !== a.workspaceId) {
      host.audit('adopt-refused', { machine: a.machineId, workspace: a.workspaceId, result: list.result, reason: m ? 'labels differ' : 'no such machine' });
      continue;
    }
    host.machines.upsert({
      machineId: m.id,
      workspaceId: a.workspaceId,
      project: a.project,
      address: null,
      tokenHash: a.tokenHash,
      repo: a.repo,
      branch: a.branch,
      title: (a.repo || 'Cloud workspace').slice(0, 200),
      volumeId: a.volumeId,
      createdAt: pool.now(),
      createOpId: a.opId,
      state: m.state === 'started' ? 'starting' : 'stopped',
      taintMarker: null,
      lastActivity: null,
    });
    pool.noteState(m.id, m.state);
    host.appendLedger('machine', { op: 'adopt', workspace: a.workspaceId, machine: m.id, result: list.result, by: a.by, bundle: list.bundleHash });
    host.audit('machine-adopted', { workspace: a.workspaceId, machine: m.id, result: list.result, by: a.by, bundle: list.bundleHash });
  }
}
