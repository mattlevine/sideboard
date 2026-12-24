import { answerCompletionLimit } from '../review/completion-check-store.js';
import { resolveSettingsAnswer, type PersonAnswerVia } from '../settings-control/requests.js';
import type { Thread } from '../types/thread.js';
import { personGitButtonText, recordPersonSyncEvent } from './orchestrator-sync.js';

export { answerCompletionLimit } from '../review/completion-check-store.js';
export { asPerson } from './person-turn.js';

/**
 * What a person's own message records before it reaches the agent: the owning
 * orchestrator's next turn hears what they wrote (`recordPersonSyncEvent`), and
 * a settings card that chat raised (`set_setting`) is decided by it, so the
 * change is in place before the agent's turn starts. A completion check left to
 * the person on that chat is answered (`answerCompletionLimit`). It does not
 * queue the message: run the send inside `asPerson` so it does not wait for a
 * turn slot (a worktree chat's turn still counts toward the cap once running).
 * Call only from the person's send paths (desktop `person-send-ipc.ts`, phone
 * `runPhonePrompt`), never from `Orchestrator.send`, which agents also call:
 * that is what keeps another agent's "allow" from approving a setting.
 * Never throws.
 */
export function recordPersonSend(
  chat: Pick<Thread, 'id'> | null | undefined,
  message: string,
  via: PersonAnswerVia = 'desktop',
): void {
  recordPersonSyncEvent(chat, message);
  if (!chat?.id) return;
  answerCompletionLimit(chat.id);
  resolveSettingsAnswer({ chatId: chat.id, message, via });
}

/** A git button the person pressed, for the owning orchestrator's digest. Never throws. */
export function recordPersonGitButton(chat: Pick<Thread, 'id'> | null | undefined, action: string): void {
  recordPersonSyncEvent(chat, personGitButtonText(action));
  if (chat?.id) answerCompletionLimit(chat.id);
}
