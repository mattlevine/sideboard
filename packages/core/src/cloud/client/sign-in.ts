import { opFingerprint } from '../op-envelope.js';
import { cleanClaudeToken, isSignInService, NOT_A_CLAUDE_TOKEN, signInText, type CloudSignInAsk, type CloudSignInView, type SignInNeed, type SignInService } from '../sign-in.js';
import { unsavedOp } from './client-outbox.js';
import type { CloudClient } from './cloud-client.js';

/**
 * A device's side of the subscription sign-ins (docs/system/self-hosted-cloud.md
 * §22.3): what the cloud host says it holds, the hand-over of one, and the
 * host's request for one in Needs you. No Node APIs.
 */

/** `supported: false` from a host deployed before SL2. */
export type CloudSignIns = { supported: boolean; services: CloudSignInView[] };

/** Null without a session. */
export async function readCloudSignIns(client: CloudClient | null): Promise<CloudSignIns | null> {
  if (!client?.role) return null;
  const services = (await client.request({ type: 'status' }, ['status'], 30_000)).signIns as CloudSignInView[] | undefined;
  return { supported: services !== undefined, services: services ?? [] };
}

/**
 * Hand the host a `claude setup-token`. The operation is sent once and never
 * saved: the token is on this device's disk at no point, and with no answer the
 * person pastes it again.
 */
export async function sendClaudeSignIn(client: CloudClient | null, raw: string, opts: { timeoutMs?: number } = {}): Promise<{ ok: boolean; message: string }> {
  const token = cleanClaudeToken(raw);
  if (!token) return { ok: false, message: NOT_A_CLAUDE_TOKEN };
  if (!client?.role) return { ok: false, message: 'Your cloud host is not connected.' };
  if (client.restricted) return { ok: false, message: 'Your cloud host’s audit history doesn’t match your copy. Only Lock works until you decide.' };
  const { op } = unsavedOp(client, 'sign-in', { service: 'claude', token });
  const fp = opFingerprint({ kind: op.kind, target: op.target, principal: op.principal, payload: op.payload });
  try {
    const reply = await client.request({ type: 'op', ...op, fp }, ['op-result', 'held'], opts.timeoutMs ?? 15_000);
    if (reply.type === 'held') return { ok: false, message: 'Your cloud host is waiting for one of your devices. Try again in a moment.' };
    if (reply.state === 'applied') return { ok: true, message: 'Signed in. Cloud turns now run on your Claude subscription.' };
    const reason = String((reply.outcome as { reason?: unknown } | undefined)?.reason ?? reply.state);
    if (reason.startsWith('unknown operation kind')) return { ok: false, message: 'Your cloud host is from an earlier release. Deploy it again, then add the sign-in.' };
    return { ok: false, message: `Your cloud host refused: ${reason}` };
  } catch {
    return { ok: false, message: 'No answer from your cloud host. Check the state here before you paste it again.' };
  }
}

/** The host's open requests for a sign-in. */
export function openSignInAsks(client: CloudClient | null): CloudSignInAsk[] {
  const asks: CloudSignInAsk[] = [];
  for (const card of client?.state.cards ?? []) {
    const service: unknown = card.fields.service;
    if (card.kind !== 'sign-in' || card.resolvedBy || !isSignInService(service)) continue;
    const reason: SignInNeed = card.fields.reason === 'rejected' ? 'rejected' : 'missing';
    asks.push({ askId: card.askId, service: service as SignInService, reason, ...signInText(service as SignInService, reason) });
  }
  return asks;
}
