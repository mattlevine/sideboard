import { evidenceTitle, threadEvidence } from '../computer-use/evidence.js';
import type { Thread } from '../types/thread.js';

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
  /** First line of a Send back prompt. The phone puts the person's note under it. */
  sendBackLead: string;
};

/** `the before and after captures (Sidebar, Review tab)`, naming at most four surfaces. */
function capturesNamed(pairs: Pick<PhoneProofPair, 'title'>[]): string {
  const names = [...new Set(pairs.map((pair) => pair.title))];
  if (names.length === 0) return 'the before and after captures';
  const rest = names.length - 4;
  return `the before and after captures (${names.slice(0, 4).join(', ')}${rest > 0 ? `, and ${rest} more` : ''})`;
}

const approveText = (captures: string) =>
  `Approved from the phone. I reviewed ${captures} and the UI change looks right. Nothing to change.`;
const sendBackLead = (captures: string) =>
  `Sent back from the phone after reviewing ${captures}. Change this before it is ready:`;

/**
 * Approve from the phone's Proof tab. A note in the chat, not a merge and not a GitHub review:
 * the person saw the UI change and accepts it. The agent carries on from there.
 */
export function phoneProofApproveText(pairs: Pick<PhoneProofPair, 'title'>[]): string {
  return approveText(capturesNamed(pairs));
}

/** Lead line of Send back. */
export function phoneProofSendBackLead(pairs: Pick<PhoneProofPair, 'title'>[]): string {
  return sendBackLead(capturesNamed(pairs));
}

/** Answer to the phone's `proof` op: the chat's worktree pairs, newest first. */
export async function phoneProofReply(
  thread: Pick<Thread, 'repoPath' | 'worktreePath'> | null,
  chatId: string,
): Promise<PhoneProofReply> {
  const pairs = (await threadEvidence(thread, chatId)).map((pair) => ({
    label: pair.label,
    title: evidenceTitle(pair.label),
    at: pair.at,
    ...(pair.before ? { before: pair.before.path } : {}),
    ...(pair.after ? { after: pair.after.path } : {}),
  }));
  const captures = capturesNamed(pairs);
  return { op: 'proof', chatId, pairs, approveText: approveText(captures), sendBackLead: sendBackLead(captures) };
}
