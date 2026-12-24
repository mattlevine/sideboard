import type { Thread } from '../types/thread.js';
import { readThread, updateThread } from './thread-store.js';

/**
 * A message the person sent waits for no turn slot
 * (docs/system/agent-orchestration.md "Turn slots"). The person's send paths
 * mark the prompt on the chat, and the drain skips the cap while it is queued.
 * Never mark from `Orchestrator.send`, which agents also call.
 */

/** Marks kept per chat. One that never reaches the queue is dropped by newer ones. */
const KEPT = 8;

/** The queued item is the prompt, or holds it on its own lines (a joined steer, "Phone\n\n…"). */
const holds = (item: string, prompt: string) => `\n${item.trim()}\n`.includes(`\n${prompt}\n`);

/**
 * Mark `prompt` as the person's before it is queued, and return it unchanged.
 * A null `chatId` marks nothing. Never throws.
 */
export function fromPerson(chatId: string | null | undefined, prompt: string): string {
  const text = prompt.trim();
  if (!chatId || !text) return prompt;
  try {
    const kept = readThread(chatId)?.personPrompts ?? [];
    updateThread(chatId, { personPrompts: [...kept.filter((p) => p !== text), text].slice(-KEPT) });
  } catch {
    // The message still goes; it only waits for a slot like any other turn.
  }
  return prompt;
}

/** The chat's queue holds a message from the person that has not started. */
export function personPromptQueued(thread: Pick<Thread, 'queue' | 'personPrompts'>): boolean {
  return Boolean(thread.personPrompts?.some((p) => thread.queue.some((item) => holds(item, p))));
}

/** `taken` left the queue for its turn: the marks it carried are spent. */
export function spentPersonPrompts(
  thread: Pick<Thread, 'personPrompts'>,
  taken: string,
  left: readonly string[],
): Pick<Thread, 'personPrompts'> {
  if (!thread.personPrompts?.length) return {};
  return {
    personPrompts: thread.personPrompts.filter((p) => !holds(taken, p) || left.some((item) => holds(item, p))),
  };
}
