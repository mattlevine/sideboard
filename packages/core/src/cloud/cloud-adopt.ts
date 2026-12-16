import type { CloudClient } from './client/cloud-client.js';
import { workspaceOp } from './client/client-flows.js';
import { cloudWorkspacesEnabled } from './cloud-create.js';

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
  if (!cloudWorkspacesEnabled()) return { ok: false, reason: 'Cloud workspaces are off. Turn on Settings → Advanced → Cloud workspaces (preview).' };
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
