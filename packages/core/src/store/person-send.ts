import { grantPersonMerge, recordPersonMergeRequest, type PersonChat } from './merge-gate.js';
import { recordOutboundDraftAnswerQuietly } from './outbound-drafts.js';
import { personGitButtonText, recordPersonSyncEvent } from './orchestrator-sync.js';

/** A broken grants file must not block the person's message. */
function quietly(record: () => unknown): void {
  try {
    record();
  } catch (err) {
    console.warn('[sideboard] could not record the merge request', err);
  }
}

/**
 * What a person's own message records before it reaches the agent (the
 * autonomy dial): an answer on a pending draft (Post, Upload, Merge, and their
 * Don't), and a merge they asked for. The owning orchestrator's next turn
 * also hears what they wrote (`recordPersonSyncEvent`). Call only from the person's send paths
 * (desktop `person-send-ipc.ts`, phone `runPhonePrompt`), never from
 * `Orchestrator.send`, which agents also call. Never throws.
 */
export function recordPersonSend(chat: PersonChat | null | undefined, message: string): void {
  recordOutboundDraftAnswerQuietly(chat?.agentBlock?.questions, message, chat?.worktreePath);
  quietly(() => recordPersonMergeRequest(chat, message));
  recordPersonSyncEvent(chat, message);
}

/** The person's Merge button: a grant for that chat's PR. Never throws. */
export function recordPersonMergeButton(chat: PersonChat | null | undefined): void {
  if (chat?.id) quietly(() => grantPersonMerge(chat, []));
}

/** A git button the person pressed (Merge also grants the merge). Never throws. */
export function recordPersonGitButton(chat: PersonChat | null | undefined, action: string): void {
  if (action === 'merge') recordPersonMergeButton(chat);
  recordPersonSyncEvent(chat, personGitButtonText(action));
}
