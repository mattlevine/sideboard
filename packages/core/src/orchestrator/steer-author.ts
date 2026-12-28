/**
 * Who wrote the prompt a steer would join onto. A person's message is stored as
 * the person sent it: appended to a prompt they did not write (a child wake, a
 * continue, another agent's goal) it has no row of its own, so the composer
 * keeps showing it as unsent and the transcript files it under that prompt.
 */
import { isJobContinuePrompt } from '../mcp/wait-for-job.js';
import { readThread, updateThread } from '../store/thread-store.js';

/** A prompt Sideboard wrote itself: a child wake or notice, or a continue turn. */
export function isSideboardPrompt(text: string): boolean {
  return (
    text.startsWith('Sideboard: ') ||
    isJobContinuePrompt(text) ||
    text.startsWith('The previous agent process ended before it finished.')
  );
}

/**
 * Whether `prompt` may become part of the `open` prompt. `openIsPerson` is
 * undefined when this process cannot tell (another process runs the turn).
 */
export function mayJoinSteer(input: {
  open: string;
  openIsPerson: boolean | undefined;
  prompt: string;
  fromPerson: boolean;
}): boolean {
  if (isSideboardPrompt(input.open) !== isSideboardPrompt(input.prompt)) return false;
  return input.openIsPerson === undefined || input.openIsPerson === input.fromPerson;
}

/**
 * A person's message interrupted a turn that had not answered. The transcript
 * keeps the two as separate rows; the agent gets the unanswered prompt again,
 * ahead of the message, in case its session never took it. It is kept on the
 * chat (`Thread.unansweredPrompt`), so a restart still tells the agent.
 * `unanswered` is what the chat held when this turn started: a turn never
 * carries its own prompt.
 */
export function withUnansweredPrompt(unanswered: string | undefined, agentPrompt: string): string {
  if (unanswered === undefined) return agentPrompt;
  return `Not answered yet, because the message after it interrupted that turn:\n\n${unanswered}\n\n---\n\n${agentPrompt}`;
}

/** The agent process has it now. A spawn that failed leaves it for the next turn. */
export function settleUnansweredPrompt(threadId: string, delivered: string | undefined): void {
  if (delivered === undefined) return;
  if (readThread(threadId)?.unansweredPrompt?.prompt === delivered) updateThread(threadId, { unansweredPrompt: null });
}
