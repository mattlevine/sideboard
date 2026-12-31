import { randomBytes } from 'node:crypto';
import { toB64url } from '../encoding.js';
import { LABELS, WORKSPACE_SIZES, type WorkspaceSize } from '../fly/fly-workspaces.js';
import type { FlyMachine } from '../fly/fly-api.js';
import { cloudHarnessRefusal } from '../harnesses.js';
import { isWorkspaceId, SEALED_MODEL_HOSTS, STACK_PROTOCOL, WORKSPACE_PATHS, type WorkspaceBoot } from '../workspace/wire.js';
import { newMachineToken } from './launch-bearers.js';
import type { WorkspaceRow } from './machine-registry.js';
import type { CreateSpec, WorkspacePoolManager } from './host-pool.js';
import { isSignInService } from '../sign-in.js';
import { mirrorState } from './host-mirror-ops.js';
import { heldProjectPath } from './project-ids.js';

/**
 * A cloud workspace create, idempotent by `opId` (docs/system/self-hosted-cloud.md
 * §18.3), with its slot reserved before any Fly call (§2.4).
 *
 * - One attempt per `opId` at a time: a second request joins the first.
 * - The registry row is written **before** Fly is called and kept through an
 *   ambiguous answer, with the token hash, the volume id and the `opId`. A
 *   retry finds the row, asks Fly for the label, and adopts the machine with
 *   the token hash its `files` carry. It creates only when Fly says no
 *   machine has that label; a lookup that fails creates nothing.
 * - The plain token is kept in memory only, for a retry in the same boot.
 *   After a restart a create that Fly never made gets a new token, and the
 *   row's hash moves with it (no machine holds the old one).
 */

/** A sealed run's names outside its VM: its sites, its agent's model, and the platform's own link to the cloud host. */
const sealedDomains = (hosts: readonly string[], harness: string): string[] => [...hosts, ...(SEALED_MODEL_HOSTS[harness] ?? []), 'sprite.internal', '*.sprite.internal'];

export type CreateResult = { state: 'applied' | 'refused' | 'unknown'; outcome: Record<string, unknown> };

/** No receipt, so the device asks again; until then this is all it can tell the person. */
const notConfirmed = (err: unknown): CreateResult => ({
  state: 'unknown',
  outcome: { reason: `the new workspace was not confirmed (${(err instanceof Error ? err.message : String(err)).slice(0, 160)})` },
});

const pendingTokens = new WeakMap<WorkspacePoolManager, Map<string, string>>();

function tokensOf(pool: WorkspacePoolManager): Map<string, string> {
  let m = pendingTokens.get(pool);
  if (!m) pendingTokens.set(pool, (m = new Map()));
  return m;
}

/** A recovered workspace's mode, from its old row: never taken from a create's payload. */
export type KeptMode = Pick<WorkspaceRow, 'autonomy'>;

/** The mode of a new workspace: the one its create names, else this Mac's default (§8.1). */
function newMode(pool: WorkspacePoolManager, spec: CreateSpec): KeptMode {
  if (spec.autonomy === 'full' || spec.autonomy === 'default') return { autonomy: spec.autonomy };
  // Never another create's choice: the Mac's own default, and the narrow one until it has said.
  return { autonomy: pool.host.store.macDefaults().autonomy ?? 'default' };
}

export const UNKNOWN_PROJECT = 'Your cloud does not have this project. Open Sideboard on your Mac, then try again.';

/**
 * A phone has no Mac paths: its create names the project by the mirror's id.
 * The repo comes from what the Mac mirrored, and the folder from what this host
 * already holds for that id, else the id stands in (project-ids.ts). One the
 * Mac has not mirrored stays without a project, and is refused.
 */
export function withProject(pool: WorkspacePoolManager, spec: CreateSpec): CreateSpec {
  if (!spec || spec.project || typeof spec.projectId !== 'string') return spec;
  const known = mirrorState(pool.host).mirror.project(spec.projectId);
  return known ? { ...spec, project: heldProjectPath(pool.host, known.id) ?? known.id, repo: known.repo } : spec;
}

export async function createOnce(pool: WorkspacePoolManager, opId: string, spec: CreateSpec, kept?: KeptMode): Promise<CreateResult> {
  const host = pool.host;
  // A harness that has not shipped is refused here, whoever asked (H0). `command` is the image's test hook.
  const refusal = spec.harness === 'command' ? null : cloudHarnessRefusal(spec.harness, pool.opts.enabledHarnesses);
  if (refusal) return { state: 'refused', outcome: { reason: refusal } };
  const existing = host.machines.all().find((r) => r.createOpId === opId && r.state !== 'archived');
  if (existing?.machineId) return { state: 'applied', outcome: { workspaceId: existing.workspaceId, machineId: existing.machineId } };
  let prior: FlyMachine | null;
  try {
    prior = await pool.byOpLabel(opId);
  } catch (err) {
    // The provider could not say whether an earlier attempt made it: create nothing.
    return notConfirmed(err);
  }
  if (prior) {
    if (existing) {
      host.machines.update(existing.workspaceId, { machineId: prior.id, state: 'starting' });
      pool.noteState(prior.id, prior.state);
      host.appendLedger('machine', { op: 'created', workspace: existing.workspaceId, machine: prior.id, opId });
      host.audit('machine-created', { workspace: existing.workspaceId, machine: prior.id, opId, adopted: true });
      return { state: 'applied', outcome: { workspaceId: existing.workspaceId, machineId: prior.id } };
    }
    const row = host.machines.byMachine(prior.id);
    if (row) return { state: 'applied', outcome: { workspaceId: row.workspaceId, machineId: prior.id } };
    // Fly has it and this host has no row (a restore): its token is unknown here. Re-adoption is `deploy --recover`'s (§18.5).
    host.audit('create-orphan', { machine: prior.id, opId });
    return { state: 'refused', outcome: { reason: 'Fly has a machine for this request that this host does not know; run sideboard cloud deploy --recover' } };
  }
  const size = spec.size ?? pool.config.size;
  const key = `create:${opId}`;
  const admitted = pool.admitCreate(size, key, opId, existing?.workspaceId ?? null, Boolean(spec.promptAutomation));
  if (!admitted.ok) return { state: 'refused', outcome: { reason: admitted.reason } };
  const tokens = tokensOf(pool);
  let token = tokens.get(opId);
  let row: WorkspaceRow;
  if (existing) {
    row = existing;
    if (!token) {
      const minted = newMachineToken();
      token = minted.token;
      row = host.machines.update(existing.workspaceId, { tokenHash: minted.tokenHash })!;
    }
  } else {
    const workspaceId = `ws_${toB64url(randomBytes(9))}`;
    if (!isWorkspaceId(workspaceId)) {
      pool.releaseReservation(key);
      return { state: 'refused', outcome: { reason: 'bad workspace id' } };
    }
    const minted = newMachineToken();
    token = minted.token;
    row = {
      machineId: '',
      workspaceId,
      project: spec.project,
      address: null,
      tokenHash: minted.tokenHash,
      repo: spec.repo,
      branch: spec.branch || '',
      title: (spec.title || spec.repo || 'Cloud workspace').slice(0, 200),
      ...(spec.kind ? { kind: spec.kind } : {}),
      ...(spec.promptAutomation ? { promptAutomation: spec.promptAutomation } : {}),
      ...(spec.askedBy ? { askedBy: spec.askedBy } : {}),
      ...(spec.lead ? { lead: spec.lead } : {}),
      volumeId: null,
      createdAt: pool.now(),
      createOpId: opId,
      image: pool.config.image,
      ...(kept ?? newMode(pool, spec)),
      ...(spec.takenOver ? { takenOver: true } : {}),
      ...(spec.takenFrom ? { takenFrom: spec.takenFrom } : {}),
      ...(spec.forMac ? { forMac: true } : {}),
      ...(spec.harness !== 'command' ? { harness: spec.harness } : {}),
      state: 'creating',
      taintMarker: null,
      lastActivity: null,
      // Sprites: no token in `files`; the router demands the boot's pinned key from the first request on (§21.3).
      ...(pool.config.channelKeys ? { bootKey: null } : {}),
    };
    host.machines.upsert(row);
    host.appendLedger('machine', { op: 'create', workspace: workspaceId, opId });
    host.audit('create-admitted', { workspace: workspaceId, project: spec.project, size, opId });
  }
  tokens.set(opId, token);
  try {
    let volumeId = row.volumeId;
    if (volumeId && !(await pool.fly.listVolumes(pool.config.app)).some((v) => v.id === volumeId)) volumeId = null;
    if (!volumeId) {
      const volume = await pool.fly.createWorkspaceVolume(pool.config.app, { name: `ws_${row.workspaceId.slice(3, 20).replace(/-/g, '_')}`.toLowerCase(), region: pool.config.region, sizeGb: pool.config.volumeGb });
      volumeId = volume.id;
      row = host.machines.update(row.workspaceId, { volumeId })!;
    }
    const boot: WorkspaceBoot = {
      ...(row.autonomy ? { autonomy: row.autonomy } : {}),
      workspaceId: row.workspaceId,
      project: row.project,
      repo: row.repo,
      branch: row.branch,
      hostAddress: pool.config.hostAddress,
      hostPort: pool.config.hostPort,
      // A project with no connector of its own still reaches the stack-wide ones (`''`, SP-d).
      // §22.5: Claude and Codex workspaces run on the sign-in, so their gateway route allows no API-key connector.
      ...(!isSignInService(spec.harness) && (pool.config.connectors?.[row.project] ?? pool.config.connectors?.['']) ? { gateway: pool.config.connectors[row.project] ?? pool.config.connectors[''] } : {}),
      stackProtocol: STACK_PROTOCOL,
      harness: spec.harness,
      ...(row.kind ? { kind: row.kind } : {}),
      ...(row.promptAutomation ? { promptAutomation: row.promptAutomation } : {}),
      ...(row.takenOver ? { handoff: true } : {}),
    };
    const guest = WORKSPACE_SIZES[size as WorkspaceSize];
    const machine = await pool.fly.createWorkspaceMachine(pool.config.app, {
      name: `ws-${row.workspaceId.slice(3, 20)}`.toLowerCase(),
      region: pool.config.region,
      image: pool.config.image,
      guest: { cpuKind: 'shared', cpus: guest.cpus, memoryMb: guest.memoryMb },
      volumeId,
      // The pin and the token go in `files` (§2.4); never a vault value (§6.3).
      files: [
        { guestPath: WORKSPACE_PATHS.hostKey, rawValue: `${host.identity.publicKey}\n` },
        { guestPath: WORKSPACE_PATHS.machineToken, rawValue: `${token}\n` },
        { guestPath: WORKSPACE_PATHS.workspace, rawValue: JSON.stringify(boot) },
      ],
      // Non-secret labels `deploy --recover` re-adopts from (§18.5).
      metadata: { [LABELS.stack]: pool.config.stack, [LABELS.role]: 'workspace', [LABELS.workspace]: row.workspaceId, [LABELS.op]: opId, [LABELS.project]: row.project, [LABELS.repo]: row.repo, [LABELS.branch]: row.branch, ...(row.autonomy ? { [LABELS.autonomy]: row.autonomy } : {}), ...(row.harness ? { [LABELS.harness]: row.harness } : {}), ...(row.kind ? { [LABELS.kind]: row.kind } : {}), ...(row.promptAutomation ? { [LABELS.promptAutomation]: row.promptAutomation.id } : {}), ...(row.promptAutomation?.sealed === false ? { [LABELS.openRun]: '1' } : {}) },
      env: { SIDEBOARD_PREVIEW: pool.config.preview ? '1' : '0' },
      ...(row.promptAutomation?.sealed ? { egressDomains: sealedDomains(row.promptAutomation.hosts ?? [], spec.harness) } : {}),
    });
    pool.noteState(machine.id, machine.state);
    pool.releaseReservation(key);
    tokens.delete(opId);
    host.machines.update(row.workspaceId, { machineId: machine.id, address: machine.privateIp ?? null, state: machine.state === 'started' ? 'starting' : 'stopped' });
    // The inventory `deploy --recover` adopts from names the Fly machine, not only its labels (§18.5).
    host.appendLedger('machine', { op: 'created', workspace: row.workspaceId, machine: machine.id, opId });
    host.audit('machine-created', { workspace: row.workspaceId, machine: machine.id, volume: volumeId, opId });
    return { state: 'applied', outcome: { workspaceId: row.workspaceId, machineId: machine.id } };
  } catch (err) {
    // Ambiguous: Fly may have made it. The row, its token hash and its volume stay; the slot stays taken until a read.
    const found = await pool.byOpLabel(opId).catch(() => null);
    if (found) {
      pool.noteState(found.id, found.state);
      pool.releaseReservation(key);
      tokens.delete(opId);
      host.machines.update(row.workspaceId, { machineId: found.id, state: 'starting' });
      host.appendLedger('machine', { op: 'created', workspace: row.workspaceId, machine: found.id, opId });
      host.audit('machine-created', { workspace: row.workspaceId, machine: found.id, opId, afterTimeout: true });
      return { state: 'applied', outcome: { workspaceId: row.workspaceId, machineId: found.id } };
    }
    pool.markReservationUnknown(key);
    host.audit('create-unknown', { workspace: row.workspaceId, opId, error: (err as Error).message.slice(0, 160) });
    return notConfirmed(err);
  }
}
