import { recordPersonMergeRequestQuietly } from './merge-gate.js';
import { recordOutboundDraftAnswerQuietly } from './outbound-drafts.js';
import type { PostDraftAskQuestion } from './outbound-autonomy.js';

/**
 * What a person's own message records before it reaches the agent (the
 * autonomy dial): an answer on a pending draft (Post, Upload, Merge, and their
 * Don't), and a merge they asked for. Call only from the person's send paths
 * (desktop `person-send-ipc.ts`, phone `runPhonePrompt`), never from
 * `Orchestrator.send`, which agents also call. Never throws.
 */
export function recordPersonSend(
  chat:
    | {
        id: string;
        repoPath?: string | null;
        worktreePath?: string | null;
        agentBlock?: { questions?: readonly PostDraftAskQuestion[] } | null;
      }
    | null
    | undefined,
  message: string,
): void {
  recordOutboundDraftAnswerQuietly(chat?.agentBlock?.questions, message, chat?.worktreePath);
  recordPersonMergeRequestQuietly(chat, message);
}
