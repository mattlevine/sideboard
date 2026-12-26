import type { AppMessage } from '../channel.js';
import type { CloudChatPage } from '../queued-wire.js';
import type { TranscriptPage } from '../workspace/transcript-page.js';
import type { CloudHost, HostSessionRow } from './cloud-host.js';
import { dropFirstMessage } from './first-message.js';
import { mirrorState } from './host-mirror-ops.js';
import { hashName } from './host-mirror-store.js';
import type { HostWorkspaces } from './host-workspaces.js';

/**
 * Reading a cloud workspace's chat (docs/system/self-hosted-cloud.md §25.7,
 * C10). A running machine is asked; a stopped one is **not woken**: the newest
 * page the host last saw is answered instead. That copy is taken when a turn
 * ends and each time the newest page is read, kept like the Mac's mirror
 * (encrypted, outside the journal, deleted by Lock), and deleted with its chat.
 */

const served = new WeakMap<CloudHost, HostWorkspaces>();

export function serveChats(workspaces: HostWorkspaces): void {
  served.set(workspaces.host, workspaces);
}

/** The person has read that a first message was not delivered (C11). */
export function dismissUnsent(host: CloudHost, workspaceId: string): void {
  const workspaces = served.get(host);
  if (workspaces) dropFirstMessage(host, workspaceId, (id, body) => workspaces.journalRow(id, body));
}

const dirOf = (workspaceId: string) => `w/${hashName(workspaceId)}`;
const fileOf = (workspaceId: string, chatId: string) => `${dirOf(workspaceId)}/${hashName(chatId)}`;

function gone(host: CloudHost, workspaceId: string): boolean {
  const row = host.machines.byWorkspace(workspaceId);
  return !row || row.state === 'archived' || row.state === 'quarantined';
}

export async function cloudChatPage(workspaces: HostWorkspaces, workspaceId: string, chatId: string, before?: number): Promise<CloudChatPage | null> {
  const { host } = workspaces;
  const files = mirrorState(host).mirror.files;
  if (gone(host, workspaceId)) {
    files.remove(dirOf(workspaceId));
    return null;
  }
  const body = await workspaces.read(workspaceId, 'transcript', chatId, undefined, before);
  if (body && Array.isArray(body.messages)) {
    const page = body as unknown as TranscriptPage;
    const at = host.now();
    // An archived chat's copy went with it: reading it again keeps no new one.
    if (before === undefined && !workspaces.rows[workspaceId]?.chats[chatId]?.archived) files.writeJson(fileOf(workspaceId, chatId), { page, at });
    return { page, live: true, at };
  }
  // Only the newest page is kept: an older one needs the machine running.
  const kept = before === undefined ? files.json<{ page: TranscriptPage; at: number }>(fileOf(workspaceId, chatId)) : null;
  return kept ? { ...kept, live: false } : null;
}

/** A workspace said something: keep the page of a turn that ended, drop that of a chat that went. */
export function noteChatEvent(workspaces: HostWorkspaces, workspaceId: string, kind: string, body: Record<string, unknown>): void {
  const chatId = typeof body.chatId === 'string' ? body.chatId : '';
  if (kind === 'archived' && !chatId && body.final === true) mirrorState(workspaces.host).mirror.files.remove(dirOf(workspaceId));
  // A first message still held is not waiting, or lost, any more once its chat got one, or is archived.
  if (kind === 'archived' || (kind === 'send' && chatId)) dropFirstMessage(workspaces.host, workspaceId, (id, row) => workspaces.journalRow(id, row), chatId || undefined);
  if (!chatId) return;
  if (kind === 'archived') mirrorState(workspaces.host).mirror.files.remove(fileOf(workspaceId, chatId));
  else if (kind === 'turn' && body.state !== 'running' && body.state !== 'stopping') {
    void cloudChatPage(workspaces, workspaceId, chatId).catch((err) => workspaces.host.say(`chat copy failed: ${err instanceof Error ? err.name : 'error'}`));
  }
}

/** `workspace-page`: any enrolled device reads; nothing is woken. */
export function handleWorkspacePage(host: CloudHost, channel: string, row: HostSessionRow, message: AppMessage): void {
  const rid = typeof message.rid === 'string' ? message.rid.slice(0, 64) : '';
  const workspaces = served.get(host);
  const workspaceId = String(message.workspaceId ?? '');
  const chatId = String(message.chatId ?? '');
  const before = typeof message.before === 'number' ? message.before : undefined;
  const answer = (result: CloudChatPage | null) => host.reply(channel, { type: 'workspace-page-result', rid, result });
  if (!workspaces || !chatId) return answer(null);
  void cloudChatPage(workspaces, workspaceId, chatId, before).then(answer, (err) => {
    host.say(`chat read failed for ${String(row.client).slice(0, 8)}: ${err instanceof Error ? err.name : 'error'}`);
    host.reply(channel, { type: 'error', op: message.type, message: 'the chat read failed' });
  });
}
