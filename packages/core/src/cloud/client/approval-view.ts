import { b64urlBytes } from '../encoding.js';
import { pairingCode } from '../keys.js';

/**
 * What the desktop's Needs you and the phone show for a cloud host that is
 * not approved yet (docs/system/self-hosted-cloud.md §2.3). Pure, so both
 * surfaces and the checks share it.
 *
 * - Only the Mac that ran `deploy` (it holds the exec-read key and the owner
 *   secret) can ever get an Approve button, and only when the key that came
 *   through the relay equals the exec key byte for byte.
 * - Every other device gets an information row and no button.
 * - The code is informational: computed from the relay's key, so a person can
 *   see a substitution next to the code `deploy` printed.
 */

export const WAITING_FOR_APPROVAL_TEXT = 'Your cloud host is waiting for approval on the Mac that deployed it';

export type CloudApprovalView =
  | { kind: 'none' }
  | { kind: 'info'; text: string; code: string | null }
  | { kind: 'checking'; execCode: string }
  | { kind: 'approve'; code: string; execCode: string }
  | { kind: 'mismatch'; code: string; execCode: string; text: string };

export function cloudApprovalView(input: {
  ownerBound: boolean;
  /** The key `deploy` read through Fly exec; only on the deploying Mac. */
  execKey: string | null;
  /** This device holds the one-time owner secret. */
  hasOwnerSecret: boolean;
  /** The key the cloud host presented through the relay in the handshake, if any yet. */
  relayKey: string | null;
  /** The comparison failed (the handshake was refused for this key). */
  mismatch: boolean;
}): CloudApprovalView {
  if (input.ownerBound) return { kind: 'none' };
  const code = input.relayKey && b64urlBytes(input.relayKey, 32) ? pairingCode(input.relayKey) : null;
  if (!input.execKey || !input.hasOwnerSecret || !b64urlBytes(input.execKey, 32)) {
    return { kind: 'info', text: WAITING_FOR_APPROVAL_TEXT, code };
  }
  const execCode = pairingCode(input.execKey);
  if (input.mismatch) {
    return {
      kind: 'mismatch',
      code: code ?? 'unknown',
      execCode,
      text: `The cloud host that answered does not match the one deploy read (${execCode}). Approve is off. Do not use this relay until you know why.`,
    };
  }
  if (!code) return { kind: 'checking', execCode };
  return { kind: 'approve', code, execCode };
}
