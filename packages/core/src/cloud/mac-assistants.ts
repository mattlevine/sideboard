import type { CloudClient } from './client/cloud-client.js';
import {
  answerConsent,
  answerWriteAsk,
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
 * Cloud → Assistants and the consent, merge and archive rows in Needs you.
 * Every answer is this Mac's signature over the exact card; nothing here
 * decides for the host.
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

export const macAnswerConsent = (client: CloudClient | null, askId: string, decision: 'allow' | 'deny', code: string | null) => answerConsent(client, askId, decision, code);
export const macAnswerWriteAsk = (client: CloudClient | null, askId: string, decision: 'allow' | 'deny') => answerWriteAsk(client, askId, decision);
