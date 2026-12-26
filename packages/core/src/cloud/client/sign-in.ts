import { opFingerprint } from '../op-envelope.js';
import { cleanClaudeToken, isDeviceSignInCode, isDeviceSignInUrl, isSignInService, NOT_A_CLAUDE_TOKEN, SIGN_IN_LABELS, signInText, type CloudSignInAsk, type CloudSignInView, type SignInNeed, type SignInService } from '../sign-in.js';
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

/** Why nothing can be sent now, or null. */
export function signInBlocker(client: CloudClient | null): string | null {
  if (!client?.role) return 'Your cloud host is not connected.';
  if (client.restricted) return 'Your cloud host’s audit history doesn’t match your copy. Only Lock works until you decide.';
  return null;
}

/**
 * One sign-in operation, sent once and never saved: a credential is on this
 * device's disk at no point, and with no answer the person does it again.
 */
async function sendSignIn(client: CloudClient | null, kind: 'sign-in' | 'sign-in-device', payload: { service: SignInService } & Record<string, string>, done: string, timeoutMs = 15_000): Promise<{ ok: boolean; message: string }> {
  const blocker = signInBlocker(client);
  if (blocker) return { ok: false, message: blocker };
  const { op } = unsavedOp(client!, kind, payload);
  const fp = opFingerprint({ kind: op.kind, target: op.target, principal: op.principal, payload: op.payload });
  try {
    const reply = await client!.request({ type: 'op', ...op, fp }, ['op-result', 'held'], timeoutMs);
    if (reply.type === 'held') return { ok: false, message: 'Your cloud host is waiting for one of your devices. Try again in a moment.' };
    if (reply.state === 'applied') return { ok: true, message: done };
    const reason = String((reply.outcome as { reason?: unknown } | undefined)?.reason ?? reply.state);
    if (reason.startsWith('unknown operation kind') || reason === 'invalid sign-in') return { ok: false, message: 'Your cloud host is from an earlier release. Deploy it again, then add the sign-in.' };
    return { ok: false, message: `Your cloud host refused: ${reason}` };
  } catch {
    return { ok: false, message: 'No answer from your cloud host. Check the state here before you try again.' };
  }
}

const signedIn = (service: SignInService) => `Signed in. Cloud turns now run on your ${SIGN_IN_LABELS[service]} subscription.`;

/** Hand the host a `claude setup-token`. */
export async function sendClaudeSignIn(client: CloudClient | null, raw: string, opts: { timeoutMs?: number } = {}): Promise<{ ok: boolean; message: string }> {
  const token = cleanClaudeToken(raw);
  if (!token) return { ok: false, message: NOT_A_CLAUDE_TOKEN };
  return sendSignIn(client, 'sign-in', { service: 'claude', token }, signedIn('claude'), opts.timeoutMs);
}

/** Hand the host the `auth.json` of a ChatGPT login made for it (§24.2). */
export function sendCodexSignIn(client: CloudClient | null, auth: string, opts: { timeoutMs?: number } = {}): Promise<{ ok: boolean; message: string }> {
  return sendSignIn(client, 'sign-in', { service: 'codex', auth }, signedIn('codex'), opts.timeoutMs);
}

/** Have the host start a device-code sign-in; the code arrives as its card. */
export function askForDeviceCode(client: CloudClient | null, opts: { timeoutMs?: number } = {}): Promise<{ ok: boolean; message: string }> {
  return sendSignIn(client, 'sign-in-device', { service: 'codex' }, 'Your cloud host is getting a code. It shows here and in Needs you.', opts.timeoutMs);
}

/** The host's open requests for a sign-in. */
export function openSignInAsks(client: CloudClient | null): CloudSignInAsk[] {
  const asks: CloudSignInAsk[] = [];
  for (const card of client?.state.cards ?? []) {
    const service: unknown = card.fields.service;
    if (card.kind !== 'sign-in' || card.resolvedBy || !isSignInService(service)) continue;
    const { url, code } = card.fields;
    const device = card.fields.reason === 'device';
    if (device && (!isDeviceSignInUrl(url) || !isDeviceSignInCode(code))) continue;
    const reason: SignInNeed = device ? 'device' : card.fields.reason === 'rejected' ? 'rejected' : 'missing';
    asks.push({ askId: card.askId, service, reason, ...signInText(service, reason), ...(device ? { url: url as string, code: code as string } : {}) });
  }
  return asks;
}
