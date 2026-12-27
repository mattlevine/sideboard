import type { CloudRow } from '../workspace-rows.js';
import { mirrorState } from './host-mirror-ops.js';
import { hashName } from './host-mirror-store.js';
import type { HostWorkspaces } from './host-workspaces.js';

/**
 * A chat's auto title (docs/system/self-hosted-cloud.md §26.1): a chat started
 * by a message with no title of its own takes that message's opening, so its
 * words. The journal keeps that the chat has one (`autoTitle`), not the words.
 * They are in one encrypted file per workspace, under the mirror key, so Lock
 * deletes them; they also go with their chat or workspace. Devices get them on
 * the rows the host serves. A title someone gave is kept as every title is.
 */

type Titles = Record<string, string>;

const fileOf = (workspaceId: string) => `titles/${hashName(workspaceId)}`;
const filesOf = (w: HostWorkspaces) => mirrorState(w.host).mirror.files;

function kept(w: HostWorkspaces, workspaceId: string): Titles {
  try {
    return filesOf(w).json<Titles>(fileOf(workspaceId)) ?? {};
  } catch {
    w.host.say('the copy of a workspace’s chat titles could not be read');
    return {};
  }
}

function save(w: HostWorkspaces, workspaceId: string, titles: Titles): void {
  if (Object.keys(titles).length) filesOf(w).writeJson(fileOf(workspaceId), titles, true);
  else filesOf(w).remove(fileOf(workspaceId));
}

/** A workspace's row event that says a chat's auto title. */
export const carriesAutoTitle = (body: Record<string, unknown>): boolean => body.autoTitle === true && typeof body.title === 'string' && body.title !== '';

/** The body the journal keeps for a row event: an auto title is kept sealed, and left out. Call it before the append. */
export function sealTitle(w: HostWorkspaces, workspaceId: string, body: Record<string, unknown>): Record<string, unknown> {
  if (!carriesAutoTitle(body)) return body;
  const { title, ...rest } = body;
  const chatId = typeof body.chatId === 'string' ? body.chatId.slice(0, 64) : '';
  const row = w.rows[workspaceId];
  // Nothing is kept for a chat or a workspace that has been archived.
  if (chatId && (row?.lifecycle ?? 'live') === 'live' && !row?.chats[chatId]?.archived) {
    const titles = kept(w, workspaceId);
    const text = String(title).slice(0, 200);
    if (titles[chatId] !== text) save(w, workspaceId, { ...titles, [chatId]: text });
  }
  return rest;
}

/** An archived chat, or a whole workspace with no `chatId`, keeps no auto title. */
export function forgetTitles(w: HostWorkspaces, workspaceId: string, chatId: string): void {
  if (!chatId) return filesOf(w).remove(fileOf(workspaceId));
  const titles = kept(w, workspaceId);
  if (!(chatId in titles)) return;
  delete titles[chatId];
  save(w, workspaceId, titles);
}

/** The rows devices read: each chat with its auto title again. `rows` are copies. */
export function fillTitles(w: HostWorkspaces, rows: CloudRow[]): void {
  for (const row of rows) {
    const untitled = Object.values(row.chats).filter((c) => !c.title && !c.archived);
    const titles = untitled.length ? kept(w, row.workspaceId) : {};
    for (const c of untitled) if (titles[c.chatId]) c.title = titles[c.chatId];
    // The host's word on the title: a device that reads this row has nothing more to ask.
    for (const c of Object.values(row.chats)) delete c.titleDue;
  }
}
