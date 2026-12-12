/**
 * Mirrors PhoneProofReply in packages/core/src/remote/phone-proof.ts. The phone app does not import core.
 * `before` / `after` are worktree paths, each loaded over the end-to-end encrypted `media` op.
 */
export type PhoneProofPair = {
  label: string;
  title: string;
  at: number;
  before?: string;
  after?: string;
};

export type PhoneProof = {
  chatId: string;
  pairs: PhoneProofPair[];
  approveText: string;
  sendBackLead: string;
  loading: boolean;
  note?: string;
};

export const PROOF_SIDES = [
  ['Before', 'before'],
  ['After', 'after'],
] as const;

export type PhoneProofSide = (typeof PROOF_SIDES)[number][1];

/** Used when the Mac sends no wording (not expected from a Mac that answers `proof`). */
const APPROVE_FALLBACK = 'Approved from the phone. The UI change looks right. Nothing to change.';
const SEND_BACK_FALLBACK = 'Sent back from the phone after reviewing the before and after captures. Change this before it is ready:';

/** Old Mac without the `proof` op. */
export const PROOF_UNSUPPORTED = 'This Mac’s Sideboard app doesn’t send proof yet. Update Sideboard on the Mac.';

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function pair(value: unknown): PhoneProofPair[] {
  if (!value || typeof value !== 'object') return [];
  const row = value as Record<string, unknown>;
  const label = text(row.label);
  const before = text(row.before);
  const after = text(row.after);
  if (!label || (!before && !after)) return [];
  const at = typeof row.at === 'number' && Number.isFinite(row.at) ? row.at : 0;
  return [{ label, title: text(row.title) || label, at, ...(before ? { before } : {}), ...(after ? { after } : {}) }];
}

/** A `proof` reply from the Mac, or undefined for any other op. */
export function proofFromPhoneReply(control: object): PhoneProof | undefined {
  const record = control as Record<string, unknown>;
  if (record.op !== 'proof') return undefined;
  const chatId = text(record.chatId);
  if (!chatId) return undefined;
  return {
    chatId,
    pairs: Array.isArray(record.pairs) ? record.pairs.flatMap(pair) : [],
    approveText: text(record.approveText) || APPROVE_FALLBACK,
    sendBackLead: text(record.sendBackLead) || SEND_BACK_FALLBACK,
    loading: false,
  };
}

/** Same as phoneProofSendBackText in core: the lead, a blank line, the note. Empty note sends nothing. */
export function proofSendBackText(lead: string, note: string): string {
  const body = note.trim();
  return body ? `${lead}\n\n${body}` : '';
}

/** `3m ago` style age for a pair heading. */
export function proofAge(at: number, now = Date.now()): string {
  if (!at) return '';
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.round(hours / 24)}d ago`;
}
