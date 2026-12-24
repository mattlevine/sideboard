import { unmetDoneWhen } from '../board/attention.js';
import { reportTargetOf } from '../orchestrator/report-target.js';
import { pruneWakeForDigest } from '../orchestrator/wake-drain.js';
import { recordPersonSyncEvent } from '../store/orchestrator-sync.js';
import { asPerson } from '../store/person-turn.js';
import { readThread } from '../store/thread-store.js';
import type { CompletionCheck } from '../types/completion-check.js';
import type { Thread } from '../types/thread.js';
import { verdictKey } from './completion-check-news.js';
import { sendBackPrompt } from './completion-check-prompt.js';
import { readCheckoutCheck, writeCheck } from './completion-check-store.js';

/** What a Done-when Needs you row offers: its two buttons, on desktop and phone. */
export type DoneWhenChoice = 'send-back' | 'accept';

export interface DoneWhenAnswer {
  chatId: string;
  choice: DoneWhenChoice;
  /** The verdict the person was looking at (`CompletionCheck.at`). */
  at?: string;
}

/**
 * The owner's queued `limit` notice asks it to brief the worker or ask the
 * person, about a verdict they have now answered. Taken out of the queue here,
 * since an outside orchestrator is handed that queue as it stands.
 */
async function dropOwnerNotice(worker: Thread, check: CompletionCheck): Promise<void> {
  const owner = reportTargetOf(worker, readThread)?.orchestrator.id;
  // No emit: the desktop rereads the owner from disk. Never fails the person's answer.
  if (owner) await pruneWakeForDigest(owner, new Set([verdictKey(check)]), () => undefined).catch(() => undefined);
}

/**
 * The person's answer to a `limit` verdict, from its Needs you row. `accept`
 * ends the row and starts no turn. `send-back` queues the misses on the worker
 * and checks the PR again when that turn ends. Only the person's own surfaces
 * call this, never an agent's. A row already answered does nothing; a verdict
 * newer than the one they saw is refused.
 */
export async function answerDoneWhen(
  { chatId, choice, at }: DoneWhenAnswer,
  /** Queue a turn on the worker: never steer, never take the composer's staged files. */
  send: (threadId: string, prompt: string) => Promise<unknown>,
  now: Date = new Date(),
): Promise<void> {
  const thread = readThread(chatId);
  const shown = thread?.completionCheck;
  if (!thread || !shown?.prUrl) return;
  const check: CompletionCheck = readCheckoutCheck(thread.worktreePath, shown.prUrl) ?? shown;
  if (!unmetDoneWhen({ ...thread, completionCheck: check })) return;
  if (at && check.at !== at) throw new Error('The completion check has a newer result. Look at it again.');

  const stamp = now.toISOString();
  const claimed: CompletionCheck = { ...check, answeredAt: stamp };
  if (choice === 'accept') {
    writeCheck(thread.worktreePath, chatId, { ...claimed, answer: 'accepted' });
    recordPersonSyncEvent(thread, 'Pressed Accept as is on the unmet Done-when.');
    await dropOwnerNotice(thread, check);
    return;
  }
  // Claimed before the send, so a second tap cannot send the misses twice.
  writeCheck(thread.worktreePath, chatId, claimed);
  const prompt = sendBackPrompt(check.misses, 'person');
  try {
    // The person's press, so the turn waits for no slot (`store/person-turn.ts`).
    await asPerson(() => send(chatId, prompt));
  } catch (err) {
    writeCheck(thread.worktreePath, chatId, check); // the row comes back
    throw err;
  }
  // `sent_back` is what makes the end of that turn check again (`runCompletionRecheck`).
  writeCheck(thread.worktreePath, chatId, {
    ...claimed,
    status: 'sent_back',
    answer: 'sent_back',
    sentAt: stamp,
    sentLead: prompt.split('\n')[0]!.trim(),
  });
  recordPersonSyncEvent(thread, 'Pressed Send back to fix on the unmet Done-when.');
  await dropOwnerNotice(thread, check);
}
