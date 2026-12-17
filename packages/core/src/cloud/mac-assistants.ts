import type { CloudClient } from './client/cloud-client.js';
import { adoptWithClient, cloudChatOwners, type CloudAdoptInput } from './cloud-adopt.js';
import {
  openConsentAsks,
  openWriteAsks,
  readAssistants,
  revokeConnector,
  setAssistants,
  type AssistantsChange,
  type CloudAssistantsView,
  type CloudConsentAsk,
  type CloudWriteAsk,
} from './client/assistants.js';
import type { RevokeState } from './client/client-state.js';

/**
 * The owner Mac's side of S3b (docs/system/self-hosted-cloud.md §17): Settings →
 * Cloud → Assistants, and the consent, merge and archive rows in Needs you as
 * information only. Those are signed on the phone (§17.4); the host refuses the
 * owner Mac's signature on them.
 */

/** Optional: a status from before S3b (or a test fixture) has neither. */
export type MacAssistantsStatus = { consents?: CloudConsentAsk[]; writeAsks?: CloudWriteAsk[] };

export function assistantsStatus(client: CloudClient | null): MacAssistantsStatus {
  return { consents: openConsentAsks(client), writeAsks: openWriteAsks(client) };
}

export async function macAssistants(client: CloudClient | null): Promise<CloudAssistantsView | null> {
  return readAssistants(client).catch(() => null);
}

export async function macSetAssistants(client: CloudClient | null, change: AssistantsChange): Promise<{ ok: boolean; message: string }> {
  if (!client?.role) return { ok: false, message: 'Your cloud host is not connected.' };
  const done = await setAssistants(client, change).catch((err: Error) => ({ view: 'failed', reason: err.message }) as const);
  if (done.view === 'applied') return { ok: true, message: change.on === true ? 'Assistants are on.' : change.on === false ? 'Assistants are off.' : 'Saved.' };
  if (done.view === 'queued') return { ok: false, message: 'Not delivered yet; it will be sent when your cloud host is back.' };
  return { ok: false, message: done.reason ?? 'Your cloud host refused the change.' };
}

export async function macRevokeAssistant(client: CloudClient | null, grantId: string): Promise<RevokeState> {
  if (!client) return 'not-recorded';
  return (await revokeConnector(client, grantId)).state;
}


/** `MacCloudAgent.assistants`: Settings → Cloud → Assistants, and the Lead's adopt_chat (§17.3, cloud-adopt.ts). */
export function macAssistantsApi(client: () => CloudClient | null, changed: () => void) {
  return {
    status: (c: CloudClient | null) => assistantsStatus(c),
    view: () => macAssistants(client()),
    set: (change: AssistantsChange) => macSetAssistants(client(), change).finally(changed),
    revoke: (grantId: string) => macRevokeAssistant(client(), grantId),
    adoptChat: (input: CloudAdoptInput) => adoptWithClient(client(), input),
    chats: () => cloudChatOwners(client()),
  };
}
