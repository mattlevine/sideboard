import { unmetDoneWhen } from '../board/attention.js';
import { completionCheckView, type CompletionCheckView } from '../board/completion-view.js';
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

/**
 * The chat's completion verdict, worded as the desktop card. `sendBack`: it is
 * still this chat's Needs you row (`unmetDoneWhen`), so Send back here carries
 * the misses and answers it.
 */
export type PhoneProofCheck = CompletionCheckView & { sendBack: boolean };

/**
 * The chat's pairs, newest first. Approve and Send back wording is the phone's
 * (`apps/mobile/phone-proof-types.ts`): it names only the pairs the person saw there.
 */
export type PhoneProofReply = { op: 'proof'; chatId: string; pairs: PhoneProofPair[]; check?: PhoneProofCheck };

/** Answer to the phone's `proof` op. */
export async function phoneProofReply(
  thread: (Pick<Thread, 'repoPath' | 'worktreePath'> & Partial<Pick<Thread, 'id' | 'status' | 'prUrl' | 'prState' | 'completionCheck'>>) | null,
  chatId: string,
): Promise<PhoneProofReply> {
  const pairs = (await threadEvidence(thread, chatId)).map((pair) => ({
    label: pair.label,
    title: evidenceTitle(pair.label),
    at: pair.at,
    ...(pair.before ? { before: pair.before.path } : {}),
    ...(pair.after ? { after: pair.after.path } : {}),
  }));
  const check = thread?.completionCheck;
  if (!check) return { op: 'proof', chatId, pairs };
  const sendBack = unmetDoneWhen(thread as Thread) !== null; // no id or open PR: no row, no Send back
  return { op: 'proof', chatId, pairs, check: { ...completionCheckView(check), sendBack } };
}
