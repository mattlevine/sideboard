import { evidenceTitle, threadEvidence, type EvidencePair } from '../computer-use/evidence.js';
import type { Thread } from '../types/thread.js';

/** Newest pairs the phone shows. Same cap as the desktop Proof tab. */
export const PHONE_PROOF_MAX_PAIRS = 6;

/**
 * One before/after pair on the phone. `before` / `after` are worktree-relative
 * paths the phone loads one at a time over the end-to-end encrypted `media` op.
 */
export type PhoneProofPair = {
  label: string;
  title: string;
  at: number;
  before?: string;
  after?: string;
};

export type PhoneProofReply = {
  op: 'proof';
  chatId: string;
  pairs: PhoneProofPair[];
  /** Prompt Approve sends to this chat. */
  approveText: string;
  /** First line of a Send back prompt. The person's note follows on its own lines. */
  sendBackLead: string;
};

function titles(pairs: PhoneProofPair[]): string {
  const names = [...new Set(pairs.map((pair) => pair.title))];
  if (names.length === 0) return 'the before and after captures';
  const shown = names.slice(0, 4).join(', ');
  const rest = names.length - Math.min(names.length, 4);
  return `the before and after captures (${shown}${rest > 0 ? `, and ${rest} more` : ''})`;
}

/**
 * Approve from the phone's Proof tab. A note in the chat, not a merge and not a GitHub review:
 * the person saw the UI change and accepts it. The agent carries on from there.
 */
export function phoneProofApproveText(pairs: PhoneProofPair[]): string {
  return `Approved from the phone. I reviewed ${titles(pairs)} and the UI change looks right. Nothing to change.`;
}

/** Lead line of Send back. The phone appends the typed note under it. */
export function phoneProofSendBackLead(pairs: PhoneProofPair[]): string {
  return `Sent back from the phone after reviewing ${titles(pairs)}. Change this before it is ready:`;
}

/** Lead line plus the note, the way the phone composes it. Empty note is no prompt. */
export function phoneProofSendBackText(lead: string, note: string): string {
  const body = note.trim();
  return body ? `${lead}\n\n${body}` : '';
}

export function phoneProofPairs(pairs: EvidencePair[]): PhoneProofPair[] {
  return pairs.slice(0, PHONE_PROOF_MAX_PAIRS).map((pair) => ({
    label: pair.label,
    title: evidenceTitle(pair.label),
    at: pair.at,
    ...(pair.before ? { before: pair.before.path } : {}),
    ...(pair.after ? { after: pair.after.path } : {}),
  }));
}

/** Answer to the phone's `proof` op: the chat's worktree pairs, newest first. */
export async function phoneProofReply(
  thread: Pick<Thread, 'repoPath' | 'worktreePath'> | null,
  chatId: string,
): Promise<PhoneProofReply> {
  const pairs = phoneProofPairs(await threadEvidence(thread, chatId));
  return {
    op: 'proof',
    chatId,
    pairs,
    approveText: phoneProofApproveText(pairs),
    sendBackLead: phoneProofSendBackLead(pairs),
  };
}
