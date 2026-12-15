import { canonicalJson, sha256B64url, utf8 } from '../encoding.js';
import { raiseCard, resolveCard } from './host-journal-ops.js';
import type { WorkspacePoolManager } from './host-pool.js';

/**
 * Archive keeps a copy first (docs/system/self-hosted-cloud.md §7, §18.5, T12j).
 *
 * 1. `archive-workspace` (an operation the cloud host owns) marks the
 *    workspace archiving, journals it, and raises "Waiting for a device to
 *    keep a copy". The machine and volume stay.
 * 2. A device asks for the chat record (`archive-fetch`): the host reads every
 *    chat's record from the workspace host (waking it if it must) and answers
 *    with the records and their hash, which it remembers.
 * 3. The device stores them durably, then sends `archive-ack` with that hash.
 *    Only an acknowledgement of exactly what was served deletes the machine and
 *    the volume. A transport acknowledgement never does; with no device
 *    online, the volume is kept and the card waits.
 */

export type ArchiveRecords = { workspaceId: string; records: { chat: Record<string, unknown>; transcript: unknown[] }[]; hash: string };

export function recordsHash(records: unknown[]): string {
  return sha256B64url(utf8(canonicalJson(records)));
}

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

/** What a device keeps: every chat's record, read from the workspace host that owns them. */
export async function serveArchive(pool: WorkspacePoolManager, workspaceId: string): Promise<ArchiveRecords | { error: string }> {
  const row = pool.host.machines.byWorkspace(workspaceId);
  if (!row?.archiving) return { error: 'not archiving' };
  if (!pool.host.router.control(row.machineId) && !(await pool.wake(workspaceId))) return { error: 'the workspace did not wake' };
  const listing = await pool.workspaces.read(workspaceId, 'row');
  const chats = Array.isArray(listing?.chats) ? (listing!.chats as { chatId: string }[]) : null;
  if (!chats) return { error: 'the workspace did not answer' };
  const records: ArchiveRecords['records'] = [];
  for (const c of chats) {
    const body = await pool.workspaces.read(workspaceId, 'chat-record', c.chatId);
    if (!body || body.error) return { error: `no record for ${c.chatId}` };
    records.push({ chat: body.chat as Record<string, unknown>, transcript: (body.transcript as unknown[]) ?? [] });
  }
  const hash = recordsHash(records);
  pool.host.machines.update(workspaceId, { archiving: { ...row.archiving, servedHash: hash } });
  return { workspaceId, records, hash };
}

/** A device kept exactly what was served: now the machine and the volume go. */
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
