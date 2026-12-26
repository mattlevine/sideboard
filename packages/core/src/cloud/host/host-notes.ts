import { keepNotes, parseNote, type CloudNote } from '../mac-note-wire.js';
import type { CloudRow } from '../workspace-rows.js';
import { mirrorState } from './host-mirror-ops.js';
import { hashName } from './host-mirror-store.js';
import type { HostWorkspaces } from './host-workspaces.js';

/**
 * The words of a note left for the Mac (docs/system/self-hosted-cloud.md
 * §25.9, §26.1). The journal keeps the note without them: its ids, the run
 * script's name, the branch and the commit. The words are in one encrypted
 * file per workspace, under the mirror key, so Lock deletes them; they also go
 * when a later note replaces theirs, and with their chat or workspace. Devices
 * get them on the rows the host serves.
 */

type Notes = Record<string, CloudNote>;

const fileOf = (workspaceId: string) => `notes/${hashName(workspaceId)}`;
const filesOf = (w: HostWorkspaces) => mirrorState(w.host).mirror.files;

function kept(w: HostWorkspaces, workspaceId: string): Notes {
  try {
    return filesOf(w).json<Notes>(fileOf(workspaceId)) ?? {};
  } catch {
    w.host.say('the copy of a workspace’s notes could not be read');
    return {};
  }
}

function save(w: HostWorkspaces, workspaceId: string, notes: Notes): void {
  if (Object.keys(notes).length) filesOf(w).writeJson(fileOf(workspaceId), notes, true);
  else filesOf(w).remove(fileOf(workspaceId));
}

/** The body the journal keeps for a note: everything but its words, which are kept sealed. Call it before the append. */
export function sealNote(w: HostWorkspaces, workspaceId: string, body: Record<string, unknown>): Record<string, unknown> {
  const note = parseNote(body, typeof body.at === 'number' ? body.at : Date.now());
  const row = w.rows[workspaceId];
  // Nothing is kept for a chat or a workspace that has been archived.
  if (note?.text && (row?.lifecycle ?? 'live') === 'live' && !row?.chats[note.chatId]?.archived) {
    // Bounded as the row is, so a note that a newer one replaced takes its words with it.
    save(w, workspaceId, keepNotes({ ...kept(w, workspaceId), [note.noteId]: note }));
  }
  return { ...body, text: '' };
}

/** An archived chat, or a whole workspace with no `chatId`, keeps no note's words. */
export function forgetNotes(w: HostWorkspaces, workspaceId: string, chatId: string): void {
  if (!chatId) return filesOf(w).remove(fileOf(workspaceId));
  save(w, workspaceId, Object.fromEntries(Object.entries(kept(w, workspaceId)).filter(([, n]) => n.chatId !== chatId)));
}

/**
 * The rows devices read: each note with its words again. One whose words are
 * deleted, with its chat or otherwise, is no longer the row's note: a device
 * would show it blank. `rows` are copies.
 */
export function fillNotes(w: HostWorkspaces, rows: CloudRow[]): void {
  for (const row of rows) {
    const all = Object.values(row.notes ?? {});
    if (!all.length) continue;
    const notes = all.some((n) => !n.text) ? kept(w, row.workspaceId) : {};
    row.notes = Object.fromEntries(
      all.flatMap((n) => {
        const text = n.text || notes[n.noteId]?.text;
        return text && !row.chats[n.chatId]?.archived ? [[n.noteId, { ...n, text }]] : [];
      }),
    );
  }
}
