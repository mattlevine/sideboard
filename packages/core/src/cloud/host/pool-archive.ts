import { randomBytes } from 'node:crypto';
import { toB64url } from '../encoding.js';
import { sealAsks } from './host-asks.js';
import { raiseCard, resolveCard } from './host-journal-ops.js';
import type { WorkspacePoolManager } from './host-pool.js';

/**
 * Archive keeps a copy first (docs/system/self-hosted-cloud.md §7, §18.5, T12j).
 *
 * 1. `archive-workspace` (an operation the cloud host owns) marks the
 *    workspace archiving, journals it, and raises "Waiting for a device to
 *    keep a copy". The machine and volume stay. From here the cloud host
 *    forwards no operation to it.
 * 2. A device asks for the chat record (`archive-fetch`, from offset 0). The
 *    first ask **freezes** the workspace (workspace/archive-freeze.ts): it
 *    refuses every operation, stops and settles its running turns, then
 *    writes one copy of every chat's record. The host remembers that copy's
 *    hash. The device reads it in pages (`offset`), each under the frame caps,
 *    and checks the hash over the whole copy.
 * 3. The device stores the copy durably, then sends `archive-ack` with that
 *    hash. Only an acknowledgement of exactly the frozen copy deletes the
 *    machine and the volume. A transport acknowledgement never does; with no
 *    device online, the volume is kept and the card waits.
 */

const card = (workspaceId: string) => `archive-${workspaceId}`;

export function requestArchive(pool: WorkspacePoolManager, workspaceId: string): { state: 'applied' | 'refused'; outcome: Record<string, unknown> } {
  const row = pool.host.machines.byWorkspace(workspaceId);
  if (!row || row.state === 'archived') return { state: 'refused', outcome: { reason: 'no such workspace' } };
  if (!row.archiving) {
    pool.host.machines.update(workspaceId, { archiving: { at: pool.now(), servedHash: null } });
    pool.workspaces.journalRow(workspaceId, {}, 'archived');
    raiseCard(pool.host, { askId: card(workspaceId), kind: 'notice', fields: { title: 'Waiting for a device to keep a copy', workspace: workspaceId } });
    pool.host.audit('archive-requested', { workspace: workspaceId });
  }
  return { state: 'applied', outcome: { workspaceId, waiting: true } };
}

/** One page of the frozen copy. Offset 0 freezes the workspace first (once; a restart serves the same copy). */
export async function serveArchive(pool: WorkspacePoolManager, workspaceId: string, offset: number): Promise<Record<string, unknown>> {
  const row = pool.host.machines.byWorkspace(workspaceId);
  if (!row?.archiving) return { error: 'not archiving' };
  if (!pool.host.router.control(row.machineId) && !(await pool.wake(workspaceId))) return { error: 'the workspace did not wake' };
  let hash = row.archiving.servedHash;
  if (offset === 0 || !hash) {
    const frozen = await pool.workspaces.read(workspaceId, 'freeze');
    if (!frozen || typeof frozen.hash !== 'string') return { error: String(frozen?.error ?? 'the workspace did not freeze') };
    hash = frozen.hash;
    if (hash !== row.archiving.servedHash) {
      pool.host.machines.update(workspaceId, { archiving: { ...row.archiving, servedHash: hash } });
      pool.host.audit('archive-frozen', { workspace: workspaceId, hash, chats: Number(frozen.chats ?? 0), chars: Number(frozen.total ?? 0) });
    }
  }
  const page = await pool.workspaces.read(workspaceId, 'archive-page', undefined, offset);
  if (!page || typeof page.chunk !== 'string') return { error: String(page?.error ?? 'the workspace did not answer') };
  if (page.hash !== hash) return { error: 'the frozen copy changed' };
  return { workspaceId, hash, offset: page.offset, total: page.total, chunk: page.chunk };
}

/** A device kept exactly the frozen copy: now the machine and the volume go. */
export async function acknowledgeArchive(pool: WorkspacePoolManager, workspaceId: string, hash: string, by: string): Promise<{ state: 'applied' | 'refused'; outcome: Record<string, unknown> }> {
  const row = pool.host.machines.byWorkspace(workspaceId);
  if (!row?.archiving) return { state: 'refused', outcome: { reason: 'not archiving' } };
  if (!row.archiving.servedHash || row.archiving.servedHash !== hash) return { state: 'refused', outcome: { reason: 'that is not the copy this host served' } };
  await pool.destroyWorkspace(workspaceId, 'archived after a device kept the chat record');
  pool.workspaces.journalRow(workspaceId, { final: true }, 'archived');
  resolveCard(pool.host, card(workspaceId), by);
  pool.host.audit('archive-kept', { workspace: workspaceId, by, hash });
  return { state: 'applied', outcome: { workspaceId, deleted: true } };
}

/** Delete a workspace's machine and volume (archive, preview recovery), and journal it in the ledger's inventory. */
export async function destroyWorkspaceOf(pool: WorkspacePoolManager, workspaceId: string, reason: string): Promise<void> {
  const row = pool.host.machines.byWorkspace(workspaceId);
  if (!row) return;
  if (row.machineId) await pool.destroyMachine(row.machineId);
  if (row.volumeId) await pool.fly.destroyVolume(pool.config.app, row.volumeId);
  pool.host.machines.update(workspaceId, { state: 'archived' });
  pool.host.appendLedger('machine', { op: 'destroy', workspace: workspaceId, machine: row.machineId });
  pool.host.audit('workspace-destroyed', { workspace: workspaceId, machine: row.machineId, volume: row.volumeId, reason });
}

/**
 * Preview recovery (§7, S2 check 13): the machine or its volume is gone.
 * A new volume and machine re-clone the pushed branch; the old volume is
 * never snapshotted, so nothing else of it can come back. When the old
 * machine's destroy fails it may still run: no second one is made, and its
 * slot stays counted.
 */
export async function recreateWorkspaceOf(pool: WorkspacePoolManager, workspaceId: string): Promise<{ workspaceId: string; machineId: string } | null> {
  const row = pool.host.machines.byWorkspace(workspaceId);
  if (!row) return null;
  // A row from before H0 does not say which harness its chats ran, and a guess would bring a Codex workspace back as Claude.
  // Nothing is destroyed: the machine, if it still runs, keeps its work, and the person is told by the audit and the caller's null.
  if (!row.harness) {
    pool.host.audit('workspace-recreate-refused', { workspace: workspaceId, reason: 'the workspace does not record its harness' });
    return null;
  }
  if (row.machineId) {
    try {
      await pool.destroyMachine(row.machineId);
    } catch (err) {
      pool.host.audit('workspace-recreate-failed', { workspace: workspaceId, machine: row.machineId, error: (err as Error).message.slice(0, 120) });
      return null;
    }
  }
  if (row.volumeId) await pool.fly.destroyVolume(pool.config.app, row.volumeId).catch(() => {});
  pool.host.machines.remove(workspaceId);
  sealAsks(pool.workspaces, workspaceId, 'archived', {}); // the replacement cannot be answered for the old one's questions
  pool.host.audit('workspace-recreating', { workspace: workspaceId, oldMachine: row.machineId, oldVolume: row.volumeId });
  const done = await pool.create(`re_${toB64url(randomBytes(16))}`.slice(0, 22), { ...(row.kind ? { kind: row.kind } : {}), ...(row.promptAutomation ? { promptAutomation: row.promptAutomation } : {}), project: row.project, repo: row.repo, branch: row.branch, title: row.title, harness: row.harness }, {
    // The mode it ran with (a row from before modes were stored ran with the default), not one chosen again.
    autonomy: row.autonomy ?? 'default',
  });
  return done.state === 'applied' ? { workspaceId: String(done.outcome.workspaceId), machineId: String(done.outcome.machineId) } : null;
}
