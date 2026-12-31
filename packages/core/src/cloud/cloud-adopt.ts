import type { CloudClient } from './client/cloud-client.js';
import { workspaceOp } from './client/client-flows.js';
import { NO_CLOUD_HOST } from './cloud-create.js';
import { cloudHostApproved } from './mac-state.js';
import { copyKey } from './cloud-copies.js';
import { retiredCloudCopies } from './mac-chat-cloud.js';

/**
 * `adopt_chat` (docs/system/self-hosted-cloud.md §17.3): the Lead takes over a
 * cloud workspace's chat with a compare-and-set on the workspace host. It
 * succeeds only while the owner still equals `expectedOwner` (an assistant's
 * `connector:<grant>`, or no owner); two Leads cannot both win, and another
 * Lead's chat is never taken. The new owner is the cross-host reference
 * `mac:<this Mac's cloud key>/<lead chat id>`. Audited on the workspace host.
 */

export type CloudAdoptInput = { workspaceId: string; chatId: string; expectedOwner: string | null; lead: string };
export type CloudAdoptResult = { ok: true; owner: string } | { ok: false; reason: string; owner?: string | null };

type Adopter = (input: CloudAdoptInput) => Promise<CloudAdoptResult>;
let adopter: Adopter | null = null;

/** The desktop registers its MacCloudAgent's adopt here (as with `setCloudWorkspaceCreator`). */
export function setCloudChatAdopter(fn: Adopter | null): void {
  adopter = fn;
}

const ID = /^[A-Za-z0-9_:/.-]{1,200}$/;

export function parseAdoptInput(raw: unknown): CloudAdoptInput | string {
  const p = (raw ?? {}) as Record<string, unknown>;
  const ws = typeof p.workspaceId === 'string' && /^ws_[A-Za-z0-9_-]{8,40}$/.test(p.workspaceId) ? p.workspaceId : null;
  const chat = typeof p.chatId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(p.chatId) ? p.chatId : null;
  const expected = p.expectedOwner === null || p.expectedOwner === undefined ? null : typeof p.expectedOwner === 'string' && ID.test(p.expectedOwner) ? p.expectedOwner : undefined;
  const lead = typeof p.lead === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(p.lead) ? p.lead : null;
  if (!ws || !chat || expected === undefined || !lead) return 'workspaceId, chatId, expectedOwner (or null) and the Lead are required';
  // A Lead adopts from an assistant or from nobody; another Lead's chat is never taken.
  if (expected?.startsWith('mac:')) return 'That chat belongs to a Lead; only an assistant’s or an unowned chat can be adopted.';
  return { workspaceId: ws, chatId: chat, expectedOwner: expected, lead };
}

/** Agent RPC `cloud.adoptChat`. */
export async function adoptCloudChat(raw: unknown): Promise<CloudAdoptResult> {
  if (!cloudHostApproved()) return { ok: false, reason: NO_CLOUD_HOST };
  const input = parseAdoptInput(raw);
  if (typeof input === 'string') return { ok: false, reason: input };
  if (!adopter) return { ok: false, reason: 'No cloud host on this Mac.' };
  return adopter(input);
}

/** The Mac's side: the compare-and-set as a workspace operation signed by this Mac's cloud client. */
export async function adoptWithClient(client: CloudClient | null, input: CloudAdoptInput): Promise<CloudAdoptResult> {
  if (!client?.role) return { ok: false, reason: 'Your cloud host is not connected.' };
  const owner = `mac:${client.device.publicKey}/${input.lead}`;
  const done = await workspaceOp(client, input.workspaceId, 'adopt', { chatId: input.chatId, expectedOwner: input.expectedOwner, owner });
  if (done.view === 'applied') return { ok: true, owner };
  const outcome = (done.outcome ?? {}) as { reason?: unknown; owner?: unknown };
  return { ok: false, reason: String(outcome.reason ?? done.reason ?? done.view), ...(typeof outcome.owner === 'string' || outcome.owner === null ? { owner: outcome.owner as string | null } : {}) };
}

/**
 * What `adopt_chat` needs to know, and nothing else (security review, finding 15): each cloud
 * chat's workspace id, chat id, owner and turn state, from this Mac's copy of the rows. Ids
 * and owners are checked against their patterns; an owner of another shape reads `other`.
 * No title, message or question text.
 */
export type CloudChatOwner = { workspaceId: string; chatId: string; owner: string | null; turn: string | null };

const OWNER = /^(connector:[A-Za-z0-9._:-]{1,128}|mac:[A-Za-z0-9_-]{43}\/[A-Za-z0-9_-]{1,100}|phone:[A-Za-z0-9_-]{1,100}|desktop:[A-Za-z0-9_-]{1,100})$/;
const TURN = new Set(['running', 'stopping', 'done', 'failed', 'stopped', 'killed']);

export function cloudChatOwners(client: CloudClient | null): CloudChatOwner[] {
  const out: CloudChatOwner[] = [];
  const retired = new Set(retiredCloudCopies());
  for (const row of Object.values(client?.state.rows ?? {})) {
    if (!/^ws_[A-Za-z0-9_-]{8,40}$/.test(row.workspaceId) || row.lifecycle === 'archived') continue;
    // An automation's run is not an agent to list or take over.
    if (row.promptAutomation || row.kind === 'automation') continue;
    for (const chat of Object.values(row.chats)) {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(chat.chatId) || chat.archived) continue;
      // A handed-back or stopped copy is not a second agent to list or take over.
      if ((row.returned && !row.kept) || retired.has(copyKey(row.workspaceId, chat.chatId))) continue;
      const owner = chat.owner === null ? null : OWNER.test(chat.owner) ? chat.owner : 'other';
      const turn = chat.turn && TURN.has(chat.turn.state) ? chat.turn.state : chat.turn ? 'unknown' : null;
      out.push({ workspaceId: row.workspaceId, chatId: chat.chatId, owner, turn });
    }
  }
  return out.slice(0, 500);
}

type Lister = () => CloudChatOwner[];
let lister: Lister | null = null;

/** The desktop registers its MacCloudAgent's lookup here. */
export function setCloudChatLister(fn: Lister | null): void {
  lister = fn;
}

/** Agent RPC `cloud.chats`. */
export function listCloudChats(): { ok: true; chats: CloudChatOwner[] } | { ok: false; reason: string } {
  if (!cloudHostApproved()) return { ok: false, reason: NO_CLOUD_HOST };
  if (!lister) return { ok: false, reason: 'No cloud host on this Mac.' };
  return { ok: true, chats: lister() };
}
