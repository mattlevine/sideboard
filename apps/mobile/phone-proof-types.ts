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
  loading: boolean;
  note?: string;
};

/** Approve or Send back on its way to the chat. `sending` until the Mac acks it with `received`. */
export type PhoneProofAnswer = {
  kind: 'approve' | 'send-back';
  sendId: string;
  /** The prompt sent, so a retry of the same text can keep `sendId`. */
  text: string;
  status: 'sending' | 'sent' | 'failed';
  error?: string;
};

/**
 * The id for an Approve or Send back. A retry of a failed answer with the same text keeps its id:
 * the first try may have reached the Mac with only the ack lost, and the Mac drops a repeated id.
 */
export function proofAnswerSendId(
  previous: (PhoneProofAnswer & { chatId: string }) | null,
  next: { kind: PhoneProofAnswer['kind']; chatId: string; text: string },
  fresh: () => string,
): string {
  const retry =
    previous?.status === 'failed' &&
    previous.kind === next.kind &&
    previous.chatId === next.chatId &&
    previous.text === next.text;
  return retry ? previous.sendId : fresh();
}

export const PROOF_SIDES = [
  ['Before', 'before'],
  ['After', 'after'],
] as const;

export type PhoneProofSide = (typeof PROOF_SIDES)[number][1];

/** Old Mac without the `proof` op. */
export const PROOF_UNSUPPORTED = 'This Mac’s Sideboard app doesn’t send proof yet. Update Sideboard on the Mac.';

/** How long Approve / Send back wait for the Mac's `received` before they say it did not arrive. */
export const PROOF_ANSWER_WAIT_MS = 20_000;
export const PROOF_ANSWER_LOST = 'The Mac did not confirm it got this. It may already be in the chat. Trying again will not send it twice.';
export const PROOF_ANSWER_DROPPED =
  'The connection to the Mac dropped, so this may not have reached it. Try again once it reconnects. It will not send twice.';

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
  return { chatId, pairs: Array.isArray(record.pairs) ? record.pairs.flatMap(pair) : [], loading: false };
}

/** Identity of the capture set on screen. A new capture is a new key, so the decision starts over. */
export function proofEvidenceKey(proof: Pick<PhoneProof, 'chatId' | 'pairs'> | null): string {
  if (!proof) return '';
  return [proof.chatId, ...proof.pairs.flatMap((pair) => [pair.before ?? '-', pair.after ?? '-'])].join('\n');
}

/** Pairs whose before and after both drew on this phone. */
export function seenProofPairs(pairs: PhoneProofPair[], seen: ReadonlySet<string>): PhoneProofPair[] {
  return pairs.filter((pair) => pair.before && pair.after && seen.has(pair.before) && seen.has(pair.after));
}

/** Why Approve / Send back are off, or null when a full pair was seen. */
export function proofGateReason(pairs: PhoneProofPair[], seen: ReadonlySet<string>): string | null {
  if (seenProofPairs(pairs, seen).length > 0) return null;
  if (!pairs.some((pair) => pair.before && pair.after)) return 'No pair has both a before and an after yet.';
  return 'Load a pair’s before and after to decide.';
}

/** `the before and after captures (Sidebar, Review tab)`, naming at most four surfaces. */
function capturesNamed(seen: PhoneProofPair[]): string {
  const names = [...new Set(seen.map((pair) => pair.title))];
  const rest = names.length - 4;
  const list = `${names.slice(0, 4).join(', ')}${rest > 0 ? `, and ${rest} more` : ''}`;
  return names.length ? `the before and after captures (${list})` : 'the before and after captures';
}

/** Approve: a note in the chat (not a merge, not a GitHub review) naming the pairs the person saw. */
export function proofApproveText(seen: PhoneProofPair[]): string {
  return `Approved from the phone. I reviewed ${capturesNamed(seen)} and the UI change looks right. Nothing to change.`;
}

/** Send back: which pairs were seen, a blank line, the note. Empty note sends nothing. */
export function proofSendBackText(seen: PhoneProofPair[], note: string): string {
  const body = note.trim();
  if (!body) return '';
  return `Sent back from the phone after reviewing ${capturesNamed(seen)}. Change this before it is ready:\n\n${body}`;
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
