import { removeQueuedItem } from '../composer/consume-attachments.js';
import { dropSyncEvents } from '../store/orchestrator-sync.js';
import { readThread, updateThread, withThreadLock } from '../store/thread-store.js';
import { readTurnLiveParts } from '../store/turn-live.js';
import type { WakeKind } from '../types/queued-wake.js';
import type { OrchestratorEvent, Thread, ThreadStatus } from '../types/thread.js';
import { isTurnEndKind, pruneQueuedWake, type QueuedWake } from './queued-wake.js';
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

/**
 * What the wait's own result reports: `wait_for_turn` on `chatId`, finished or
 * still running. A finished result is that chat's newest turn end, so that one
 * item is not repeated as an event. A running result reports no turn end: an
 * earlier failure of a restarted chat stays an event.
 */
export type WaitReports = { chatId: string; stillRunning: boolean };

/** Drop the newest turn end of the chat a finished wait result already reports. */
function withoutReported(wake: QueuedWake | null, reports: WaitReports | undefined): QueuedWake | null {
  if (!wake || !reports || reports.stillRunning) return wake;
  const child = wake.children.find((c) => c.childId === reports.chatId);
  const last = child?.items.filter((i) => isTurnEndKind(i.kind)).at(-1);
  return last ? pruneQueuedWake(wake, (c, i) => c === child && i === last) : wake;
}

/**
 * Take the caller's queued wake into a wait result. Call it only on the path
 * that returns that result to the caller: what it takes is delivered, so it
 * leaves the queue for good. `reports` is what the result itself says
 * (`WaitReports`). The caller's finished live reads count too where this
 * process runs the turn (the desktop's Agent RPC host). Empty when there is no
 * wake or nothing in it was news.
 */
export async function takeWaitEvents(
  callerId: string | null | undefined,
  opts: { reports?: WaitReports; emit?: (event: OrchestratorEvent) => void } = {},
): Promise<WaitEvent[]> {
  if (!callerId || !waitInboxReady(callerId)) return [];
  const taken = await withThreadLock(callerId, async () => {
    const thread = readThread(callerId);
    const wake = thread?.queuedWake;
    const index = wake ? thread.queue.indexOf(wake.text) : -1;
    if (!thread || !wake || index < 0) return null;
    const left = withoutReported(pruneSeenWake(thread, wake, readTurnLiveParts(callerId)), opts.reports);
    const removed = removeQueuedItem(thread.queue, thread.queueAttachments, index, thread.queuePerson);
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
        summary: [item.text, item.detail].filter(Boolean).join('\n'),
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
