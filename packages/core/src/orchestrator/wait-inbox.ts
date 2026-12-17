import { removeQueuedItem } from '../composer/consume-attachments.js';
import { dropSyncEvents } from '../store/orchestrator-sync.js';
import { readThread, updateThread, withThreadLock } from '../store/thread-store.js';
import { readTurnLiveParts } from '../store/turn-live.js';
import type { WakeKind } from '../types/queued-wake.js';
import type { MessagePart, OrchestratorEvent, Thread, ThreadStatus } from '../types/thread.js';
import { pruneSeenWake, wakeQueueEditPatch } from './wake-drain.js';

/**
 * Child → parent news delivered into the parent's wait. While an orchestrator
 * is blocked in `wait_for_turn` or `wait_for_job`, its children's notices
 * (turn ends, halts, questions, `notify_orchestrator`) fold into its one
 * queued wake (`queued-wake.ts`) as usual; the wait sees that wake, returns
 * early, and takes it under the thread lock. The taken news is the wait
 * result's `events` and counts as delivered: it leaves the queue, starts no
 * turn, and the next "since your last turn" digest does not repeat it. Items
 * the turn already read (`pruneSeenWake`) are dropped, not returned. Works from any process (the stdio MCP server, the Agent RPC host,
 * an outside chat's server): the wake lives on disk with the queue.
 */

/** One child event a wait returned. `status` is the chat's status now. */
export type WaitEvent = {
  chatId: string;
  title: string;
  kind: WakeKind;
  status: ThreadStatus | null;
  summary: string;
  at: string;
};

export const WAIT_EVENTS_HINT =
  'events: news from other chats you own that arrived during this wait. It is delivered here and will not start another turn. Act on what needs you (a failed or blocked chat, a question); read get_turn_result before telling the person a result. Then continue: call the wait again.';

/** The caller has a queued wake a wait would take. A cheap read, no lock: checked on every wait tick. */
export function waitInboxReady(callerId: string | null | undefined): boolean {
  if (!callerId) return false;
  const t = readThread(callerId);
  return Boolean(t?.queuedWake && t.queue.includes(t.queuedWake.text));
}

/** The wait in flight, as a tool part: the chat it waits on reports its own turn end in the wait's fields. */
export function waitingOnPart(chatId: string): MessagePart {
  return { type: 'tool', id: `wait-inbox-${chatId}`, name: 'wait_for_turn', status: 'running', input: { ref: chatId } } as MessagePart;
}

/**
 * Take the caller's queued wake into a wait result. `waitingOn` is the chat a
 * `wait_for_turn` waits on: its turn end is that wait's own result, not an
 * event. The caller's live turn parts count too where this process runs the
 * turn (the desktop's Agent RPC host). Empty when there is no wake or nothing
 * in it was news.
 */
export async function takeWaitEvents(
  callerId: string | null | undefined,
  opts: { waitingOn?: string; emit?: (event: OrchestratorEvent) => void } = {},
): Promise<WaitEvent[]> {
  if (!callerId || !waitInboxReady(callerId)) return [];
  const taken = await withThreadLock(callerId, async () => {
    const thread = readThread(callerId);
    const wake = thread?.queuedWake;
    const index = wake ? thread.queue.indexOf(wake.text) : -1;
    if (!thread || !wake || index < 0) return null;
    const live = [...readTurnLiveParts(callerId), ...(opts.waitingOn ? [waitingOnPart(opts.waitingOn)] : [])];
    const left = pruneSeenWake(thread, wake, live);
    const removed = removeQueuedItem(thread.queue, thread.queueAttachments, index);
    // An outside orchestrator's inbox can sit `queued`; a Sideboard-run parent is mid-turn here.
    const idle = removed.queue.length === 0 && thread.status === 'queued';
    updateThread(callerId, { ...removed, ...wakeQueueEditPatch(thread, index), ...(idle ? { status: 'idle' as const } : {}) });
    opts.emit?.({ type: 'queue_changed', threadId: callerId, queue: removed.queue });
    if (idle) opts.emit?.({ type: 'status_changed', threadId: callerId, status: 'idle' });
    return { left, eventIds: wake.children.flatMap((c) => c.items.flatMap((i) => (i.eventId ? [i.eventId] : []))) };
  });
  if (!taken) return [];
  dropSyncEvents(callerId, taken.eventIds);
  return taken.left ? eventsOf(taken.left.children, readThread) : [];
}

function eventsOf(
  children: NonNullable<Thread['queuedWake']>['children'],
  find: (id: string) => Thread | null | undefined,
): WaitEvent[] {
  const events: WaitEvent[] = [];
  for (const c of children) {
    const child = find(c.childId);
    for (const item of c.items) {
      events.push({
        chatId: c.childId,
        title: child?.title?.trim() || 'Untitled',
        kind: item.kind,
        status: child?.status ?? null,
        summary: item.text,
        at: item.at,
      });
    }
  }
  return events.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
}

/** `events` and its hint for a wait result; nothing when no events. */
export function waitEventFields(events: readonly WaitEvent[]): { events?: WaitEvent[]; eventsHint?: string } {
  return events.length ? { events: [...events], eventsHint: WAIT_EVENTS_HINT } : {};
}
