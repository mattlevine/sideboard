import type { Thread } from '../types/thread.js';
import { personGitButtonText, recordPersonSyncEvent } from './orchestrator-sync.js';

/**
 * What a person's own message records before it reaches the agent: the owning
 * orchestrator's next turn hears what they wrote (`recordPersonSyncEvent`).
 * Call only from the person's send paths (desktop `person-send-ipc.ts`, phone
 * `runPhonePrompt`), never from `Orchestrator.send`, which agents also call.
 * Never throws.
 */
export function recordPersonSend(chat: Pick<Thread, 'id'> | null | undefined, message: string): void {
  recordPersonSyncEvent(chat, message);
}

/** A git button the person pressed, for the owning orchestrator's digest. Never throws. */
export function recordPersonGitButton(chat: Pick<Thread, 'id'> | null | undefined, action: string): void {
  recordPersonSyncEvent(chat, personGitButtonText(action));
}
