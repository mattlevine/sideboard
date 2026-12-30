import { readAskedBy } from '../asked-by.js';
import { keepNotes, type CloudNote } from '../mac-note-wire.js';
import { readTurnAsk } from '../turn-ask.js';
import type { CloudAskView, CloudChatView, CloudRow, CloudUnsent } from '../workspace-rows.js';
import type { WorkspaceRow } from './machine-registry.js';

/**
 * The cloud host's view of every workspace row (docs/system/self-hosted-cloud.md
 * §18.1–18.2), from three sources, so journal retention never erases a row:
 * - the machine registry: every workspace this host has, its title, machine
 *   state and archive state (canonical for those);
 * - each workspace host's own state, read when it connects (`read row`):
 *   its chats and asks, as they stand;
 * - the retained journal (rows the reducer built from entries): the newest
 *   word wherever it still has the entry, and the only record of workspaces
 *   already archived and removed.
 * Every call returns new objects: a snapshot taken at a boundary cannot see
 * later changes through a shared reference (S2d review 11).
 */

export type LiveState = { chats: { chatId: string; title?: string; state?: string; owner?: string | null; startedBy?: string; turn?: { turnId: string; state: string } | null; queued?: number }[]; asks: { askId: string; chatId: string; header: string; options: string[]; content?: unknown; state: string; answer?: string; by?: string; at: number; answeredAt?: number }[]; notes?: CloudNote[] };

/** How a workspace's own ask record reads on a row. */
function askView(a: LiveState['asks'][number]): CloudAskView {
  const open = a.state === 'open';
  const content = open ? readTurnAsk(a.content) : null;
  return { askId: a.askId, chatId: a.chatId, header: a.header, options: a.options, ...(content ? { content } : {}), resolvedBy: open ? null : a.state === 'withdrawn' ? 'workspace' : (a.by ?? 'unknown'), answer: open ? null : (a.answer ?? null), ...(a.state === 'withdrawn' ? { withdrawn: true } : {}), at: a.at, resolvedAt: a.answeredAt ?? null };
}

const empty = (workspaceId: string, at: number): CloudRow => ({ workspaceId, title: '', machine: null, lifecycle: 'live', setup: null, chats: {}, asks: {}, sources: {}, outOfDate: false, updatedAt: at });

export function mergedRows(journal: Record<string, CloudRow>, registry: WorkspaceRow[], live: ReadonlyMap<string, LiveState>, unsent: Record<string, CloudUnsent> = {}): CloudRow[] {
  const out = new Map<string, CloudRow>();
  for (const [id, row] of Object.entries(journal)) out.set(id, structuredClone(row));
  for (const reg of registry) {
    const row = out.get(reg.workspaceId) ?? empty(reg.workspaceId, reg.createdAt);
    row.title = reg.title || row.title;
    if (reg.repo) row.repo = reg.repo;
    if (reg.branch) row.branch = reg.branch;
    if (reg.harness) row.harness = reg.harness;
    if (reg.kind) row.kind = reg.kind;
    if (reg.promptAutomation) row.promptAutomation = reg.promptAutomation.id;
    if (reg.askedBy) row.startedBy = reg.askedBy;
    row.machine = reg.state;
    if (reg.forMac) row.forMac = true;
    else delete row.forMac;
    if (reg.returned) row.returned = true;
    else delete row.returned;
    if (reg.machineId) row.machineId = reg.machineId;
    if (reg.state === 'archived') row.lifecycle = 'archived';
    else if (reg.archiving && row.lifecycle === 'live') row.lifecycle = 'archiving';
    // The host's own record, which journal retention does not take.
    const lost = unsent[reg.workspaceId];
    delete row.unsent;
    if (lost) row.unsent = { [lost.chatId]: lost };
    const state = live.get(reg.workspaceId);
    for (const c of state?.chats ?? []) {
      if (row.chats[c.chatId]) continue;
      const chat: CloudChatView = { chatId: c.chatId, ...(c.title ? { title: c.title } : {}), turn: c.turn ?? null, archived: c.state === 'archived', owner: c.owner ?? null, queued: c.queued ?? 0, ...(c.startedBy ? { startedBy: readAskedBy(c.startedBy) } : {}) };
      row.chats[c.chatId] = chat;
    }
    for (const a of state?.asks ?? []) {
      // The journal's word on a question wins (its answer is newer than this read); the read fills what retention dropped.
      const have = row.asks[a.askId];
      const read = askView(a);
      if (!have) row.asks[a.askId] = read;
      else {
        if (!have.header) Object.assign(have, { header: a.header, options: a.options, chatId: have.chatId || a.chatId, at: a.at });
        if (!have.resolvedBy && read.resolvedBy) Object.assign(have, { resolvedBy: read.resolvedBy, answer: read.answer, resolvedAt: read.resolvedAt, ...(read.withdrawn ? { withdrawn: true } : {}) });
        if (!have.resolvedBy && !have.content && read.content) have.content = read.content;
        if (have.resolvedBy) delete have.content;
      }
    }
    if (state?.notes?.length) row.notes = keepNotes({ ...Object.fromEntries(state.notes.map((n) => [n.noteId, n])), ...row.notes });
    out.set(reg.workspaceId, row);
  }
  return [...out.values()];
}
