import { latestTurnImagePath } from '../agents/tool-images.js';
import { personNeedsYouBlock } from '../board/home-board.js';
import { PLAN_FILE_REL } from '../plan/plan-present.js';
import { latestPendingPlanQuestions } from '../plan/ask-user.js';
import { chatAttentionSeen } from '../store/chat-seen.js';
import type { Thread } from '../types/thread.js';
import { phoneListDecision } from './phone-artifact.js';
import type { PhoneChatSummary } from './phone-chats.js';
import { phoneListAsk } from './phone-list-ask.js';
import { permissionViewFromBlock } from './phone-permission.js';
import { phoneReviewChatIds } from './phone-review-prs.js';

/** Same Approve message as the desktop composer with an empty notes field. */
export function phonePlanApproveText(): string {
  return `Implement the plan in ${PLAN_FILE_REL}.`;
}

/** Reason plus the payload a Needs you row can answer without `op: 'open'`. */
export function needsYouFields(thread: Thread, prOwner: boolean): Pick<PhoneChatSummary, 'attention' | 'proof' | 'doneWhen' | 'needsYou' | 'blockedReason' | 'ask' | 'permission' | 'plan' | 'decision' | 'turnImage'> {
  const { attention, cause, reason } = chatAttentionSeen(thread, { reviewRequested: phoneReviewChatIds().has(thread.id), prOwner });
  if (cause === 'done_when') {
    const { at, misses } = thread.completionCheck!;
    return { attention, needsYou: true, blockedReason: reason, proof: true, doneWhen: { at, misses } };
  }
  if (attention === 'failed') return { attention, needsYou: true, blockedReason: reason };
  // A cloud question is a card the phone already reads from the cloud; a note or an upgrade is the Mac's to act on.
  const waits = cause === 'cloud' ? thread.cloud?.waits : undefined;
  // Read on a phone: the Mac is "your Mac" there.
  if (waits === 'script') return { attention, needsYou: true, blockedReason: reason.replace('this Mac', 'your Mac') };
  if (waits === 'return') return { attention, needsYou: true, blockedReason: reason };
  if (waits === 'update') return { attention, needsYou: true, blockedReason: `${reason} from your Mac` };
  const block = attention === 'needs_input' ? personNeedsYouBlock(thread) : null;
  if (!block) return { attention };
  const turnImage = latestTurnImagePath(thread.messages, thread.worktreePath);
  const base = { attention, needsYou: true as const, blockedReason: block.reason, ...(turnImage ? { turnImage } : {}) };
  if (block.source === 'decision' && block.decision) {
    return { ...base, decision: phoneListDecision(block.decision) };
  }
  if (block.source === 'permission') {
    const permission = permissionViewFromBlock(block);
    return permission ? { ...base, permission } : base;
  }
  if (block.source === 'plan') {
    return { ...base, plan: { text: phonePlanApproveText() } };
  }
  if (block.source === 'ask_user') {
    const pending = latestPendingPlanQuestions({
      messages: thread.messages,
      agentBlock: thread.agentBlock,
      dismissedQuestionSignature: thread.dismissedQuestionSignature,
      status: thread.status,
    });
    if (!pending?.questions.length) return base;
    return { ...base, ask: phoneListAsk(pending.questions) };
  }
  return base;
}
