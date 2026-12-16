import { readThread, updateThread, withThreadLock, findThreadByRef } from '../store/thread-store.js';
import { readTurnLiveParts } from '../store/turn-live.js';
import { removeQueuedItem, shiftQueuedItem } from '../composer/consume-attachments.js';
import { isDismissedAskUserBlock } from '../board/agent-block-view.js';
import { lastAgentReply } from '../threads/injected-notices.js';
import type { OrchestratorEvent, Thread, ThreadAttachment } from '../types/thread.js';
import { observeChild } from './child-turn-wake.js';
import {
  askWakeKey,
  deliveredByDigest,
  isTurnEndKind,
  pruneQueuedWake,
  wakeSteerVerdict,
  type QueuedWake,
  type WakeItem,
} from './queued-wake.js';
import { orchestratorsAnswerAsks } from '../store/app-settings.js';
import { isUnclaimedSteerRequest, nextSteerRequest } from './steer-request.js';

/**
 * The orchestrator's side of a parent's queued wake (`queued-wake.ts`): when
 * to interrupt for it, and what to drop when it starts or when a digest
 * already delivered it. Desktop host only (the process that drains queues).
 *
 * A deferred interrupt is bound to one wake (`SteerRequest.wakeId`): it only
 * ever steers that wake while it is still the front queue item, and Stop,
 * removing or editing the wake, or the wake starting, cancels it.
 */

/** How often a deferred wake steer re-checks the parent's turn for a safe point. */
export const WAKE_STEER_RETRY_MS = 1_000;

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
 * Whether `finishSteer` should interrupt. Acting on a persisted request
 * (`fromRequest`: reconcile, a deferred retry), one bound to a wake that is no
 * longer the front item has `lapsed`: claim it and do nothing (it must not
 * stop a turn for whatever is at the front now). A direct steer (the person
 * promoting an item) is never lapsed. A steer whose front
 * item is the queued wake waits for a safe point in the running turn
 * (`wakeSteerVerdict`). Any other steer (the person, send_to_peer, ask_git) is `now`.
 */
export function wakeSteerGate(
  threadId: string,
  inFlight: boolean,
  fromRequest: boolean,
): 'now' | 'wait' | 'after-turn' | 'lapsed' {
  const thread = readThread(threadId);
  const req = thread?.steerRequest;
  if (fromRequest && thread && req?.wakeId && isUnclaimedSteerRequest(req) && !frontWake(thread, req.wakeId)) return 'lapsed';
  const wake = frontWake(thread);
  if (!wake || !inFlight) return 'now';
  // Judge only what still justifies stopping the turn now: a question that was
  // answered, replaced, or became forPerson while the steer waited no longer does.
  return wakeSteerVerdict(readTurnLiveParts(threadId), urgentNow(wake), resolveRef);
}

/**
 * Whether an item that asked to interrupt still should, checked right before
 * the stop: a question must still be pending on the child and still be one an
 * orchestrator may answer (Settings allows it, no question is forPerson).
 * Blocked children and halts stay urgent.
 */
export function stillUrgent(childId: string, item: WakeItem): boolean {
  if (!item.interrupt) return false;
  if (item.kind !== 'input-required') return true;
  const child = readThread(childId);
  if (!item.askKey || !askStillPending(child, item.askKey)) return false;
  if (child?.agentBlock?.questions?.some((q) => q.forPerson)) return false;
  try {
    return orchestratorsAnswerAsks();
  } catch {
    return false;
  }
}

/** The wake with the interrupt flag kept only on items that are still urgent. */
function urgentNow(wake: QueuedWake): QueuedWake {
  return {
    ...wake,
    children: wake.children.map((c) => ({
      ...c,
      items: c.items.map((i) => (i.interrupt && !stillUrgent(c.childId, i) ? { ...i, interrupt: undefined } : i)),
    })),
  };
}

/** Deferred wake steers: one retry timer per parent, bound to one wake. */
export class WakeSteerRetry {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  /**
   * Keep an unclaimed steer request bound to the front wake (a restart or
   * reconcile retries too) and re-check soon, while the turn is still in flight here.
   */
  hold(threadId: string, opts: { inFlight: () => boolean; steer: () => void }): void {
    const pending = readThread(threadId);
    const wake = frontWake(pending);
    if (!pending || !wake) return;
    const req = nextSteerRequest(pending.steerRequest, wake.id);
    if (req !== pending.steerRequest) updateThread(threadId, { steerRequest: req });
    if (this.timers.has(threadId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(threadId);
      const thread = readThread(threadId);
      const live = thread?.steerRequest;
      // The wake started, was edited or removed, or Stop canceled this request.
      if (!thread || !live?.wakeId || !isUnclaimedSteerRequest(live) || !frontWake(thread, live.wakeId)) return;
      // The turn ended first: the wake runs as the next turn, no interrupt.
      if (!opts.inFlight()) return;
      opts.steer();
    }, WAKE_STEER_RETRY_MS);
    timer.unref?.();
    this.timers.set(threadId, timer);
  }

  clear(threadId: string): void {
    const timer = this.timers.get(threadId);
    if (timer) clearTimeout(timer);
    this.timers.delete(threadId);
  }

  /** Stop, or the wake left the queue: drop the timer and claim a request bound to a wake. */
  cancel(threadId: string): void {
    this.clear(threadId);
    const thread = readThread(threadId);
    if (thread?.steerRequest?.wakeId && isUnclaimedSteerRequest(thread.steerRequest)) {
      updateThread(threadId, { steerRequest: claimed(thread) });
    }
  }
}

/**
 * Patch for a queue change that touches item `index` (edit, remove): when it
 * is the queued wake, let go of the record and of an interrupt bound to it.
 */
export function wakeQueueEditPatch(thread: Thread, index: number): Partial<Thread> {
  const wake = thread.queuedWake;
  if (!wake || thread.queue[index] !== wake.text) return {};
  const bound = thread.steerRequest?.wakeId === wake.id && isUnclaimedSteerRequest(thread.steerRequest);
  return { queuedWake: null, ...(bound ? { steerRequest: claimed(thread) } : {}) };
}

/** The child is still waiting on the question `askKey` names (not answered, skipped, or replaced). */
export function askStillPending(child: Thread | null | undefined, askKey: string): boolean {
  const block = child?.agentBlock;
  if (!child || block?.source !== 'ask_user') return false;
  if (isDismissedAskUserBlock(block, child.dismissedQuestionSignature)) return false;
  return askWakeKey(child.id, block) === askKey;
}

/**
 * The parent is about to run its queued wake: drop items it already has — a
 * turn end its last turn read with wait_for_turn / get_turn_result, or a
 * question the person has since answered. A question still pending stays,
 * even while the child is mid-turn. Null when nothing is left.
 */
export function pruneWakeAtStart(thread: Thread, wake: QueuedWake): QueuedWake | null {
  const parts = lastAgentReply(thread.messages)?.parts;
  return pruneQueuedWake(wake, (c, item) => {
    if (isTurnEndKind(item.kind)) {
      const ended = Date.parse(item.at);
      return observeChild(parts, c.childId, Number.isFinite(ended) ? ended : 0, resolveRef, { canceled: item.kind === 'canceled' }) === 'seen';
    }
    if (item.kind === 'input-required' && item.askKey) return !askStillPending(readThread(c.childId), item.askKey);
    return false;
  });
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
    const removed = removeQueuedItem(thread.queue, thread.queueAttachments, index);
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
): Promise<{ prompt: string | null; attachments: ThreadAttachment[] } | null> {
  return withThreadLock(threadId, async () => {
    const latest = readThread(threadId);
    const shifted = latest ? shiftQueuedItem(latest.queue, latest.queueAttachments) : null;
    if (!latest || !shifted) return null;
    const wake = frontWake(latest);
    const pruned = wake ? pruneWakeAtStart(latest, wake) : null;
    updateThread(threadId, {
      queue: shifted.queue,
      queueAttachments: shifted.queueAttachments,
      // Always write the snapshot, including [] for text-only, so
      // takePending cannot fall back to leftover pending or composer files.
      pendingTurnAttachments: shifted.attachments,
      ...(wake ? wakeQueueEditPatch(latest, 0) : {}),
    });
    opts.emit({ type: 'queue_changed', threadId, queue: shifted.queue });
    return { prompt: wake ? (pruned?.text ?? null) : shifted.prompt, attachments: shifted.attachments };
  });
}

/**
 * Startup reconcile marks a parent whose agent died `stopped` (a crash stop).
 * That is not the person's Stop: a queued wake must not be stranded by it.
 */
export function crashStrandedWake(thread: Thread): boolean {
  return thread.status === 'stopped' && thread.stop?.kind === 'crash' && Boolean(thread.queuedWake && thread.queue.includes(thread.queuedWake.text));
}
