import type { LogEntry } from '../revocation-log.js';
import { answerCard } from './client-flows.js';
import { enqueue, QueuedError, RestrictedError, sendOp } from './client-outbox.js';
import { revokeState, type OpView, type RevokeState } from './client-state.js';
import { CloudClientError, type CloudClient } from './cloud-client.js';

/**
 * Assistants on the cloud host, from any of the person's devices
 * (docs/system/self-hosted-cloud.md §17, S3b). The client library: the owner
 * Mac and the phone both use it. No Node APIs.
 *
 * - **Consent** (§17.4): the card shows three codes; the person picks the one
 *   the browser shows. A wrong pick signs nothing. The answer is the device's
 *   signature over exactly the pending request, through `answerCard`.
 * - **Revoke** is a `revoke-connector` log entry (§19.1 R3). It shows "Revoked
 *   on your cloud host" only with the host's signed acknowledgement.
 * - **On, off and projects** are an `assistants` operation, receipted.
 */

export type CloudConsentAsk = {
  askId: string;
  /** Three codes, one of them the browser's. */
  codes: string[];
  redirectHost: string;
  /** `cimd`: "client metadata fetched from <its host>"; `dcr`: "self-registered". */
  verification: 'cimd' | 'dcr';
  /** What the app calls itself: shown as such, never as an identity. */
  clientName: string;
  /** The host the metadata came from, for a `cimd` app. */
  metadataHost: string | null;
  scopes: string[];
  projectNames: string[];
};

/** Open consent cards of the host's current boot. */
export function openConsentAsks(client: CloudClient | null): CloudConsentAsk[] {
  if (!client?.boot) return [];
  return client.state.cards
    .filter((c) => c.kind === 'connector-consent' && !c.resolvedBy && c.boot === client.boot && c.display?.consent)
    .map((c) => {
      const d = c.display!.consent!;
      let metadataHost: string | null = null;
      try {
        metadataHost = d.verification === 'cimd' ? new URL(String(c.fields.clientId)).host : null;
      } catch {
        metadataHost = null;
      }
      return { askId: c.askId, codes: d.codes, redirectHost: d.redirectHost, verification: d.verification, clientName: d.clientName, metadataHost, scopes: [...(c.fields.scopes as string[])], projectNames: d.projectNames };
    });
}

/** The verification line the card shows (§17.4). */
export function consentVerificationText(ask: Pick<CloudConsentAsk, 'verification' | 'metadataHost'>): string {
  return ask.verification === 'cimd' ? `Client metadata fetched from ${ask.metadataHost ?? 'a known assistant'}` : 'Self-registered (name not verified)';
}

export function consentScopeText(scopes: readonly string[]): string {
  return scopes.includes('cloud:write') ? 'See cloud workspaces’ status, create them and send them work' : 'See cloud workspaces’ status';
}

/**
 * Answer a consent card. Allow needs the code the person picked to be the
 * request's own; a wrong pick is refused here and signs nothing. Deny signs
 * whatever was picked (a deny is always safe and is signed too).
 */
export async function answerConsent(client: CloudClient | null, askId: string, decision: 'allow' | 'deny', pickedCode: string | null): Promise<{ ok: boolean; message: string }> {
  if (!client?.role) return { ok: false, message: 'Your cloud host is not connected.' };
  const card = client.state.cards.find((c) => c.askId === askId && c.kind === 'connector-consent' && !c.resolvedBy && c.boot === client.boot);
  if (!card) return { ok: false, message: 'That request was already answered or has expired.' };
  if (decision === 'allow' && pickedCode !== card.fields.shortCode) return { ok: false, message: 'That code does not match the one in your browser. Nothing was approved.' };
  try {
    const done = await answerCard(client, askId, decision);
    if (done.view === 'applied') return { ok: true, message: decision === 'allow' ? 'Allowed. Your assistant can continue.' : 'Denied.' };
    if (done.view === 'queued') return { ok: false, message: 'Not delivered yet; it will be sent when your cloud host is back.' };
    return { ok: false, message: `Your cloud host refused the answer (${String(done.outcome?.reason ?? done.view)}).` };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

/** Revoke an assistant's grant: one of three states, never merged (§2.7, §17.5). */
export async function revokeConnector(client: CloudClient, grantId: string, opts: { hostTimeoutMs?: number } = {}): Promise<{ entry: LogEntry; state: RevokeState }> {
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(grantId)) throw new CloudClientError('invalid grant id');
  const entry = client.sign('revoke-connector', { grantId });
  await client.flushOutbox();
  if (client.role) {
    try {
      await client.sync(opts.hostTimeoutMs ?? 4000);
    } catch {
      // The host did not answer; the relay copy reaches it when it does.
    }
  }
  return { entry, state: revokeState(client.state, entry.id) };
}

export type AssistantsChange = { on?: boolean; projects?: string[]; dailyCreates?: number };

/** Settings → Cloud → Assistants. Turning on is refused, with why, when the host or relay cannot enforce revocation. */
export async function setAssistants(client: CloudClient, change: AssistantsChange, opts: { timeoutMs?: number } = {}): Promise<{ opId: string; view: OpView | 'queued'; reason?: string }> {
  if (client.restricted) throw new RestrictedError();
  const item = enqueue(client, 'assistants', change as unknown as Record<string, unknown>);
  try {
    const done = await sendOp(client, item, opts.timeoutMs);
    return { opId: item.op.opId, view: done.view, ...(done.note ? { reason: done.note } : {}) };
  } catch (err) {
    if (err instanceof QueuedError) return { opId: item.op.opId, view: 'queued' };
    throw err;
  }
}

/** An assistant's merge or archive request (§17.4), waiting for a device's signature over the exact target. */
export type CloudWriteAsk = { askId: string; kind: 'merge' | 'archive'; title: string; detail: string | null; workspace: string; fields: Record<string, unknown> };

/** Open `merge` and `archive` cards of the host's current boot. */
export function openWriteAsks(client: CloudClient | null): CloudWriteAsk[] {
  if (!client?.boot) return [];
  return client.state.cards
    // A workspace's own merge card (S4) is answered beside the tool asks (mcp-asks.ts), on the desktop too.
    .filter((c) => (c.kind === 'merge' || c.kind === 'archive') && c.display?.origin !== 'workspace' && !c.resolvedBy && c.boot === client.boot)
    .map((c) => ({
      askId: c.askId,
      kind: c.kind as 'merge' | 'archive',
      title: c.display?.title ?? (c.kind === 'merge' ? `Merge PR #${String(c.fields.pr)}?` : 'Archive a cloud workspace?'),
      detail: c.display?.detail ?? null,
      workspace: String(c.fields.workspace ?? c.fields.workspaceId ?? ''),
      fields: { ...c.fields },
    }));
}

/** Sign and send the person's answer to a merge or archive card. */
export async function answerWriteAsk(client: CloudClient | null, askId: string, decision: 'allow' | 'deny'): Promise<{ ok: boolean; message: string }> {
  if (!client?.role) return { ok: false, message: 'Your cloud host is not connected.' };
  if (!openWriteAsks(client).some((a) => a.askId === askId)) return { ok: false, message: 'That request was already answered or has expired.' };
  try {
    const done = await answerCard(client, askId, decision);
    if (done.view === 'applied') return { ok: true, message: decision === 'allow' ? 'Approved.' : 'Denied.' };
    if (done.view === 'queued') return { ok: false, message: 'Not delivered yet; it will be sent when your cloud host is back.' };
    return { ok: false, message: `Your cloud host refused the answer (${String(done.outcome?.reason ?? done.view)}).` };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : String(err) };
  }
}

/** Settings → Cloud → Assistants, from the host's `status` (names and hosts, never tokens). */
export type CloudAssistantsView = {
  on: boolean;
  projects: { id: string; name: string; chosen: boolean }[];
  dailyCreates: number;
  grants: { id: string; clientName: string; verified: boolean; redirectHost: string; scopes: string[]; projects: string[]; createdAt: number; lastUsedAt: number | null; revokedAt: number | null }[];
  url: string | null;
  /** The connector child's state on the host, and why it is not serving (S3b-c). */
  runner?: { state: 'off' | 'starting' | 'certificate' | 'serving' | 'error'; error: string | null; tunnel: string | null } | null;
};

export async function readAssistants(client: CloudClient | null): Promise<CloudAssistantsView | null> {
  if (!client?.role) return null;
  const status = await client.request({ type: 'status' }, ['status']);
  return (status.assistants as CloudAssistantsView | undefined) ?? null;
}
