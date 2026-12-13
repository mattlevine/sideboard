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
 * The chat's pairs, newest first. Approve and Send back wording is the phone's
 * (`apps/mobile/phone-proof-types.ts`): it names only the pairs the person saw there.
 */
export type PhoneProofReply = { op: 'proof'; chatId: string; pairs: PhoneProofPair[] };

/** Answer to the phone's `proof` op. */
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
  return { op: 'proof', chatId, pairs };
}
