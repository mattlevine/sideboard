import {
  extractPendingPlanQuestions,
  isQuestionCardPart,
  lastTopLevelToolIsAskUser,
} from '../plan/ask-user.js';
import type { AgentBlockSource } from '../types/agent-block.js';
import type { MessagePart, Thread, ThreadStatus, TokenUsage } from '../types/thread.js';
import { lastAgentReply } from '../threads/injected-notices.js';

/**
 * Lifecycle of one worktree turn, in A2A (Agent2Agent) task vocabulary.
 *
 * Sideboard `ThreadStatus` is a process/liveness field (`queued`, `running`,
 * `idle`, `stopped`, `error`, `broken`, …) and `stillRunning` is derived from
 * heartbeats. Coordinators had to combine both plus prose hints to know what
 * happened. `TaskState` collapses that into one value:
 *
 * | taskState        | meaning                                                   |
 * |------------------|-----------------------------------------------------------|
 * | submitted        | queued — waiting for a concurrency slot, not started      |
 * | working          | the agent is running this turn                            |
 * | input-required   | unanswered `ask_user`, even if a later tool ran           |
 * | completed        | turn ended with an answer                                 |
 * | failed           | runner / agent error, or worktree missing (`broken`)      |
 * | canceled         | force-stopped before finishing                            |
 *
 * `rejected` and `auth-required` exist in A2A but have no Sideboard source yet.
 * See docs/system/agent-orchestration.md.
 */
export type TaskState =
  | 'submitted'
  | 'working'
  | 'input-required'
  | 'completed'
  | 'failed'
  | 'canceled';

/** Terminal states — the child is not going to do more on its own. */
export function isTerminalTaskState(state: TaskState): boolean {
  return state !== 'submitted' && state !== 'working';
}

/** Terminal but not a finished answer — the coordinator has to act. */
export function isIncompleteTaskState(state: TaskState): boolean {
  return state === 'failed' || state === 'canceled';
}

/** Terminal and not a successful answer (includes waiting on the user). */
export function needsCoordinatorAction(state: TaskState): boolean {
  return isIncompleteTaskState(state) || state === 'input-required';
}

/** True when the turn's last agent action was `ask_user` / AskUserQuestion. */
export function endedOnAskUser(parts: MessagePart[] | undefined): boolean {
  return lastTopLevelToolIsAskUser(parts);
}

/**
 * True when a top-level ask_user is still in the turn. A later tool does not
 * finish the question. A skipped signature does. A later user reply is
 * `userAnswered` on {@link deriveTaskState}.
 */
export function turnWaitingOnAskUser(
  parts: MessagePart[] | undefined,
  dismissedQuestionSignature?: string | null,
): boolean {
  if (!parts?.length) return false;
  let ask: MessagePart | null = null;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    if (isQuestionCardPart(part)) {
      ask = part;
      break;
    }
  }
  if (!ask) return false;
  const dismissed = dismissedQuestionSignature?.trim();
  if (!dismissed) return true;
  const pending = extractPendingPlanQuestions([ask]);
  if (!pending?.signature) return false;
  return pending.signature !== dismissed;
}

/** A real user message after the agent reply that asked. Host continues do not count. */
export function userRepliedAfterAgent<T extends { role: string; origin?: string }>(
  messages: T[] | undefined,
  lastAgent: T | undefined,
): boolean {
  if (!messages || !lastAgent) return false;
  const index = messages.lastIndexOf(lastAgent);
  if (index < 0) return false;
  for (let i = index + 1; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === 'user' && message.origin !== 'continue') return true;
  }
  return false;
}

export function deriveTaskState(input: {
  status: ThreadStatus | string;
  stillRunning: boolean;
  /** Parts of the last agent reply (not an injected notice). */
  lastAgentParts?: MessagePart[];
  dismissedQuestionSignature?: string | null;
  /** A real user message landed after the agent reply that asked. */
  userAnswered?: boolean;
}): TaskState {
  if (input.stillRunning) {
    return input.status === 'queued' ? 'submitted' : 'working';
  }
  switch (input.status) {
    case 'error':
    case 'broken':
      return 'failed';
    case 'stopped':
      return 'canceled';
    default:
      return !input.userAnswered &&
        turnWaitingOnAskUser(input.lastAgentParts, input.dismissedQuestionSignature)
        ? 'input-required'
        : 'completed';
  }
}

/** taskState of a chat's latest turn, from its record (`getTurnResult`, wakes, the digest). */
export function threadTaskState(
  thread: Pick<Thread, 'status' | 'messages' | 'dismissedQuestionSignature'>,
  stillRunning: boolean,
): TaskState {
  const lastAgent = lastAgentReply(thread.messages);
  return deriveTaskState({
    status: thread.status,
    stillRunning,
    lastAgentParts: lastAgent?.parts,
    dismissedQuestionSignature: thread.dismissedQuestionSignature,
    userAnswered: userRepliedAfterAgent(thread.messages, lastAgent),
  });
}

/** Snapshot returned by `getTurnResult`. Block fields are optional so older test doubles typecheck. */
export type TurnResult = {
  text: string;
  status: string;
  taskState: TaskState;
  sessionId: string | null;
  lastError: string | null;
  stillRunning: boolean;
  progress: string | null;
  lastActivityAt: string | null;
  usage: TokenUsage | null;
  /** Ms since the chat's first prompt, as of this read. Null before there is one. */
  sinceFirstPromptMs?: number | null;
  blockedReason?: string | null;
  blockedSource?: AgentBlockSource | null;
  /** Why an owned worker's PR does not yet meet its Done-when (`doneWhenNote`). */
  doneWhen?: string | null;
};
