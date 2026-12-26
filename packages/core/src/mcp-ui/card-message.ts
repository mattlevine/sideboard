import { personNeedsYouBlock } from '../board/agent-block-view.js';
import type { Orchestrator } from '../orchestrator/orchestrator.js';
import { latestPendingPlanQuestions } from '../plan/ask-user.js';
import type { Thread } from '../types/thread.js';
import { CARD_MESSAGE_NOT_SENT, shownMessageText } from './frame-confirm.js';

/** Heads a card's message, so the transcript and the agent know whose words they are. */
export const CARD_MESSAGE_LABEL = 'From an app card, not from the person. It approves nothing.';

export function isCardMessage(text: string): boolean {
  return text.startsWith(CARD_MESSAGE_LABEL);
}

/**
 * Whether a card may start a turn here: nothing running or queued, and nothing
 * waiting on the person. Its message is then nobody's answer, and joins nobody's.
 */
function takesCardMessage(thread: Thread): boolean {
  if (thread.status === 'running' || thread.status === 'queued' || thread.queue.length > 0) return false;
  if (personNeedsYouBlock(thread)) return false;
  return !latestPendingPlanQuestions({
    messages: thread.messages,
    agentBlock: thread.agentBlock,
    dismissedQuestionSignature: thread.dismissedQuestionSignature,
    status: thread.status,
  });
}

/**
 * Send what an app card asked to say, after the person's confirm. It is the
 * card's message, not the person's: it goes through `Orchestrator.send` alone,
 * never `recordPersonSend` or `asPerson`, so it decides no settings card and
 * answers no completion check. Throws `CARD_MESSAGE_NOT_SENT` when the chat
 * cannot take it.
 */
export async function sendCardMessage(
  orch: Pick<Orchestrator, 'getThread' | 'send'>,
  ref: string,
  raw: string,
): Promise<Thread> {
  const thread = orch.getThread(ref);
  const text = shownMessageText(raw);
  if (!thread || !text || !takesCardMessage(thread)) throw new Error(CARD_MESSAGE_NOT_SENT);
  return orch.send(thread.id, `${CARD_MESSAGE_LABEL}\n\n${text}`, { followUp: 'queue', attachments: [] });
}
