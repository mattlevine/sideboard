import { readThread, updateThread, withThreadLock, findThreadByRef } from '../store/thread-store.js';
import { readTurnLiveParts } from '../store/turn-live.js';
import { removeQueuedItem, shiftQueuedItem } from '../composer/consume-attachments.js';
import { lastAgentReply } from '../threads/injected-notices.js';
import type { OrchestratorEvent, Thread, ThreadAttachment } from '../types/thread.js';
import { observeChild } from './child-turn-wake.js';
import {
  deliveredByDigest,
  isTurnEndKind,
  pruneQueuedWake,
  wakeSteerVerdict,
  type QueuedWake,
} from './queued-wake.js';
import { claimSteerRequest, isUnclaimedSteerRequest, nextSteerRequest } from './steer-request.js';
import { threadTaskState } from './task-state.js';

/**
 * The orchestrator's side of a parent's queued wake (`queued-wake.ts`): when
 * to interrupt for it, and what to drop when it starts or when a digest
 * already delivered it. Desktop host only (the process that drains queues).
 */

/** How often a deferred wake steer re-checks the parent's turn for a safe point. */
export const WAKE_STEER_RETRY_MS = 1_000;

type Emit = (event: OrchestratorEvent) => void;
const resolveRef = (ref: string) => findThreadByRef(ref)?.id ?? null;

/**
 * A steer whose front item is the parent's queued wake waits for a safe
 * point in the running turn (`wakeSteerVerdict`). Any other steer (the
 * person, send_to_peer, ask_git) is `now`.
 */
export function wakeSteerGate(threadId: string, inFlight: boolean): 'now' | 'wait' | 'after-turn' {
  const thread = readThread(threadId);
  const wake = thread?.queuedWake;
  if (!thread || !wake || thread.queue[0] !== wake.text || !inFlight) return 'now';
  return wakeSteerVerdict(readTurnLiveParts(threadId), wake, resolveRef);
}

/** Deferred wake steers: one retry timer per parent. */
export class WakeSteerRetry {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();

  /** Keep an unclaimed steer request (a restart or reconcile retries too) and re-check soon. */
  hold(threadId: string, steer: () => void): void {
    const pending = readThread(threadId);
    if (pending && !isUnclaimedSteerRequest(pending.steerRequest)) {
      updateThread(threadId, { steerRequest: nextSteerRequest(pending.steerRequest) });
    }
    if (this.timers.has(threadId)) return;
    const timer = setTimeout(() => {
      this.timers.delete(threadId);
      const thread = readThread(threadId);
      const wake = thread?.queuedWake;
      // The wake started (the turn ended first), or was edited or removed.
      if (!thread || !wake || thread.queue[0] !== wake.text) return;
      if (isUnclaimedSteerRequest(thread.steerRequest)) steer();
    }, WAKE_STEER_RETRY_MS);
    timer.unref?.();
    this.timers.set(threadId, timer);
  }

  clear(threadId: string): void {
    const timer = this.timers.get(threadId);
    if (timer) clearTimeout(timer);
    this.timers.delete(threadId);
  }
}

/**
 * The parent is about to run its queued wake: drop children whose news it
 * already has — a turn end its last turn read with wait_for_turn /
 * get_turn_result, or a lone question the person has since answered. Null
 * when nothing is left.
 */
export function pruneWakeAtStart(
  thread: Thread,
  wake: QueuedWake,
  looksLive: (t: Thread) => boolean,
): QueuedWake | null {
  const parts = lastAgentReply(thread.messages)?.parts;
  return pruneQueuedWake(wake, (c) => {
    const { kind, at } = c.latest;
    if (isTurnEndKind(kind)) {
      const ended = Date.parse(at);
      return observeChild(parts, c.childId, Number.isFinite(ended) ? ended : 0, resolveRef, { canceled: kind === 'canceled' }) === 'seen';
    }
    if (kind === 'input-required' && c.earlier.length === 0) {
      const child = readThread(c.childId);
      return !child || threadTaskState(child, looksLive(child)) !== 'input-required';
    }
    return false;
  });
}

/** A turn starting now delivered a digest with these events: the queued wake drops what it reported. */
export async function pruneWakeForDigest(threadId: string, delivered: ReadonlySet<string>, emit: Emit): Promise<void> {
  if (delivered.size === 0) return;
  await withThreadLock(threadId, async () => {
    const thread = readThread(threadId);
    const wake = thread?.queuedWake;
    if (!thread || !wake) return;
    const index = thread.queue.indexOf(wake.text);
    if (index < 0) return void updateThread(threadId, { queuedWake: null });
    const left = pruneQueuedWake(wake, (c) => deliveredByDigest(c, delivered));
    if (left === wake) return;
    if (left) {
      const queue = thread.queue.slice();
      queue[index] = left.text;
      updateThread(threadId, { queue, queuedWake: left });
      return emit({ type: 'queue_changed', threadId, queue });
    }
    const removed = removeQueuedItem(thread.queue, thread.queueAttachments, index);
    updateThread(threadId, { ...removed, queuedWake: null });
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
  opts: { looksLive: (t: Thread) => boolean; emit: Emit },
): Promise<{ prompt: string | null; attachments: ThreadAttachment[] } | null> {
  return withThreadLock(threadId, async () => {
    const latest = readThread(threadId);
    const shifted = latest ? shiftQueuedItem(latest.queue, latest.queueAttachments) : null;
    if (!latest || !shifted) return null;
    const wake = latest.queuedWake;
    const isWake = Boolean(wake && shifted.prompt === wake.text);
    const pruned = isWake && wake ? pruneWakeAtStart(latest, wake, opts.looksLive) : null;
    updateThread(threadId, {
      queue: shifted.queue,
      queueAttachments: shifted.queueAttachments,
      // Always write the snapshot, including [] for text-only, so
      // takePending cannot fall back to leftover pending or composer files.
      pendingTurnAttachments: shifted.attachments,
      ...(isWake ? { queuedWake: null } : {}),
    });
    if (isWake) claimSteerRequest(threadId);
    opts.emit({ type: 'queue_changed', threadId, queue: shifted.queue });
    return { prompt: isWake ? (pruned?.text ?? null) : shifted.prompt, attachments: shifted.attachments };
  });
}
