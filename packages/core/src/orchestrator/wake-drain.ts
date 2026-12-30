import { readThread, updateThread, withThreadLock, findThreadByRef } from '../store/thread-store.js';
import { removeQueuedItem, shiftQueuedItem } from '../composer/consume-attachments.js';
import { isDismissedAskUserBlock } from '../board/agent-block-view.js';
import { isInternalAgentStatusText } from '../agents/message-parts.js';
import { doneWhenNote, verdictKeyPrefix } from '../review/completion-check-news.js';
import { isInjectedNoticeText, isResumeNote } from '../threads/injected-notices.js';
import type { MessagePart, OrchestratorEvent, Thread, ThreadAttachment } from '../types/thread.js';
import { observeChild, readChildSince } from './child-turn-wake.js';
import { askWakeKey, deliveredByDigest, isTurnEndKind, pruneQueuedWake, type QueuedWake } from './queued-wake.js';
import { followQueuedEdit } from './schedule-outcome.js';
import { isUnclaimedSteerRequest } from './steer-request.js';

/**
 * The orchestrator's side of a parent's queued wake (`queued-wake.ts`): what
 * to drop when it starts, when a wait takes it (`wait-inbox.ts`), or when a
 * digest already delivered it. A wake never interrupts a running turn.
 * Desktop host only for draining; pruning is shared with the wait.
 */

type Emit = (event: OrchestratorEvent) => void;
const resolveRef = (ref: string) => findThreadByRef(ref)?.id ?? null;
const claimed = (t: Thread) => (t.steerRequest ? { ...t.steerRequest, claimedAt: new Date().toISOString() } : null);

/** The parent's queued wake, when it is the front queue item (and has `wakeId`, when given). */
export function frontWake(thread: Thread | null | undefined, wakeId?: string): QueuedWake | null {
  const wake = thread?.queuedWake;
  if (!thread || !wake || thread.queue[0] !== wake.text) return null;
  return wakeId && wake.id !== wakeId ? null : wake;
}

/**
 * Whether `finishSteer` should interrupt. A request from an older build bound
 * to a wake (`SteerRequest.wakeId`) that is no longer the front item has
 * `lapsed`: claim it and do nothing. When the front item is the queued wake
 * and a turn is in flight, never interrupt (`after-turn`): child news reaches
 * a running parent through its wait (`wait-inbox.ts`) or runs after the turn.
 * Any other steer (the person, send_to_peer, ask_git) is `now`.
 */
export function wakeSteerGate(
  threadId: string,
  inFlight: boolean,
  fromRequest: boolean,
): 'now' | 'after-turn' | 'lapsed' {
  const thread = readThread(threadId);
  const req = thread?.steerRequest;
  if (fromRequest && thread && req?.wakeId && isUnclaimedSteerRequest(req) && !frontWake(thread, req.wakeId)) return 'lapsed';
  return frontWake(thread) && inFlight ? 'after-turn' : 'now';
}

/** Stop: claim an older build's interrupt still bound to a queued wake, so a restart does not act on it. */
export function dropWakeSteer(threadId: string): void {
  const thread = readThread(threadId);
  if (thread?.steerRequest?.wakeId && isUnclaimedSteerRequest(thread.steerRequest)) {
    updateThread(threadId, { steerRequest: claimed(thread) });
  }
}

/**
 * Patch for a queue change that touches item `index` (edit, remove, take):
 * when it is the queued wake, let go of the record and of an older build's
 * interrupt bound to it.
 */
export function wakeQueueEditPatch(thread: Thread, index: number): Partial<Thread> {
  const wake = thread.queuedWake;
  if (!wake || thread.queue[index] !== wake.text) return {};
  const bound = thread.steerRequest?.wakeId === wake.id && isUnclaimedSteerRequest(thread.steerRequest);
  return { queuedWake: null, ...(bound ? { steerRequest: claimed(thread) } : {}) };
}

/** The person rewrote queue item `index`: a wake there is theirs now, and an automation run follows it. */
export function editedPromptPatch(thread: Thread, index: number, text: string): Partial<Thread> {
  followQueuedEdit(thread, index, text);
  return wakeQueueEditPatch(thread, index);
}

/** The child is still waiting on the question `askKey` names (not answered, skipped, or replaced). */
export function askStillPending(child: Thread | null | undefined, askKey: string): boolean {
  const block = child?.agentBlock;
  if (!child || block?.source !== 'ask_user') return false;
  if (isDismissedAskUserBlock(block, child.dismissedQuestionSignature)) return false;
  return askWakeKey(child.id, block) === askKey;
}

/** The parent's last `n` real turns' tool parts, oldest first (one reply per turn). */
export function recentTurnParts(thread: Thread, n = 2): MessagePart[] {
  const turns: MessagePart[][] = [];
  for (let i = thread.messages.length - 1; i >= 0 && turns.length < n; i--) {
    const m = thread.messages[i]!;
    if (m.role !== 'agent' || m.origin || isInjectedNoticeText(m.text) || isResumeNote(m.text) || isInternalAgentStatusText(m.text)) continue;
    turns.unshift(m.parts ?? []);
  }
  return turns.flat();
}

/**
 * Drop the items the parent already has: news its current turn (`live`, while
 * it runs) or its previous turn read with wait_for_turn / get_turn_result on
 * that child after the event (a turn end it saw finished, or a block or
 * question it saw), or a question the person has since answered. A report is
 * never dropped: it leaves no block, so no read carries its words. A read still
 * in flight has delivered nothing yet, so it drops nothing (the wait that
 * takes the wake says what its own result reports). Null when nothing is left.
 */
export function pruneSeenWake(thread: Thread, wake: QueuedWake, live: readonly MessagePart[] = []): QueuedWake | null {
  const done = recentTurnParts(thread);
  const parts = [...done, ...live];
  return pruneQueuedWake(wake, (c, item) => {
    const at = Date.parse(item.at);
    const since = Number.isFinite(at) ? at : 0;
    if (isTurnEndKind(item.kind)) {
      const opts = { canceled: item.kind === 'canceled' };
      // The newest finished watch on that child decides: this turn's live one, else the last turns'.
      const finished = live.filter((p) => p.type !== 'tool' || p.status !== 'running');
      const now = observeChild(finished, c.childId, since, resolveRef, opts);
      if (now === 'seen') return true;
      return now === null && observeChild(done, c.childId, since, resolveRef, opts) === 'seen';
    }
    // A verdict is news whatever the parent read; drop "unmet" once nothing is.
    // A report is too: reading the child shows none of it.
    if (item.kind === 'met' || item.kind === 'report') return false;
    if (item.kind === 'unmet') {
      const child = readThread(c.childId);
      const current = child?.completionCheck?.prUrl;
      // A verdict on a PR the chat has since left is still unheard.
      if (current && !item.askKey?.startsWith(verdictKeyPrefix(current))) return false;
      return !doneWhenNote(child);
    }
    if (item.kind === 'input-required' && item.askKey && !askStillPending(readThread(c.childId), item.askKey)) return true;
    return readChildSince(parts, c.childId, since, resolveRef);
  });
}

/** The parent is about to run its queued wake: what is left after `pruneSeenWake`. */
export function pruneWakeAtStart(thread: Thread, wake: QueuedWake): QueuedWake | null {
  return pruneSeenWake(thread, wake);
}

/** A turn starting now delivered a digest: the queued wake drops exactly the events and questions it carried. */
export async function pruneWakeForDigest(threadId: string, delivered: ReadonlySet<string>, emit: Emit): Promise<void> {
  if (delivered.size === 0) return;
  await withThreadLock(threadId, async () => {
    const thread = readThread(threadId);
    const wake = thread?.queuedWake;
    if (!thread || !wake) return;
    const index = thread.queue.indexOf(wake.text);
    if (index < 0) return void updateThread(threadId, { queuedWake: null });
    const left = pruneQueuedWake(wake, (_c, item) => deliveredByDigest(item, delivered));
    if (left === wake) return;
    if (left) {
      const queue = thread.queue.slice();
      queue[index] = left.text;
      updateThread(threadId, { queue, queuedWake: left });
      return emit({ type: 'queue_changed', threadId, queue });
    }
    const removed = removeQueuedItem(thread.queue, thread.queueAttachments, index, thread.queuePerson);
    updateThread(threadId, { ...removed, ...wakeQueueEditPatch(thread, index) });
    emit({ type: 'queue_changed', threadId, queue: removed.queue });
  });
}

/**
 * Take the front queue item under the thread lock (a child's wake folds into
 * the queue from another process). The queued wake leaves the queue here, so
 * later notices start a new one, after `pruneWakeAtStart`. `prompt` is null
 * when the wake had nothing left: no turn for it. Null when the queue is empty.
 */
export async function takeQueuedPrompt(
  threadId: string,
  opts: { emit: Emit },
): Promise<{ prompt: string | null; attachments: ThreadAttachment[]; person: boolean } | null> {
  return withThreadLock(threadId, async () => {
    const latest = readThread(threadId);
    const shifted = latest ? shiftQueuedItem(latest.queue, latest.queueAttachments, latest.queuePerson) : null;
    if (!latest || !shifted) return null;
    const wake = frontWake(latest);
    const pruned = wake ? pruneWakeAtStart(latest, wake) : null;
    updateThread(threadId, {
      queue: shifted.queue,
      queueAttachments: shifted.queueAttachments,
      queuePerson: shifted.queuePerson,
      // Always write the snapshot, including [] for text-only, so
      // takePending cannot fall back to leftover pending or composer files.
      pendingTurnAttachments: shifted.attachments,
      ...(wake ? wakeQueueEditPatch(latest, 0) : {}),
    });
    opts.emit({ type: 'queue_changed', threadId, queue: shifted.queue });
    return {
      prompt: wake ? (pruned?.text ?? null) : shifted.prompt,
      attachments: shifted.attachments,
      person: Boolean(latest.queuePerson?.[0]),
    };
  });
}

/**
 * Startup reconcile marks a parent whose agent died `stopped` (a crash stop).
 * That is not the person's Stop: a queued wake must not be stranded by it.
 */
export function crashStrandedWake(thread: Thread): boolean {
  return thread.status === 'stopped' && thread.stop?.kind === 'crash' && Boolean(thread.queuedWake && thread.queue.includes(thread.queuedWake.text));
}
