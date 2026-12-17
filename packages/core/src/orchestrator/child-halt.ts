import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import { readThread } from '../store/thread-store.js';
import type { Thread, ThreadStatus } from '../types/thread.js';
import { reportTargetOf } from './report-target.js';

const HALT_STATUSES = new Set<ThreadStatus>(['stopped', 'error', 'broken']);

/** Statuses that mean the child did not finish the requested turn. */
export function isIncompleteChildStatus(status: string): boolean {
  return HALT_STATUSES.has(status as ThreadStatus);
}

export function chatLink(thread: Pick<Thread, 'id' | 'title'>): string {
  const title = thread.title?.trim() || 'Untitled';
  return `[${title}](sideboard://chat/${thread.id})`;
}

/**
 * `child worktree [X](…)` (or `child orchestrator` when X is an orchestration
 * chat), plus `(via [P](…))` when X reached the coordinator through a worktree parent.
 */
export function childWorktreeLabel(
  child: Pick<Thread, 'id' | 'title'> & Partial<Pick<Thread, 'sourceType' | 'repoPath'>>,
  via?: Pick<Thread, 'id' | 'title'> | null,
): string {
  const viaText = via ? ` (via ${chatLink(via)})` : '';
  const kind = isOrchestratorThread(child as Pick<Thread, 'sourceType' | 'repoPath'>) ? 'orchestrator' : 'worktree';
  return `child ${kind} ${chatLink(child)}${viaText}`;
}

export function childHaltNotice(
  child: Thread,
  status: ThreadStatus,
  via?: Pick<Thread, 'id' | 'title'> | null,
): string {
  const why = child.lastError?.trim();
  const extra = why ? ` lastError: ${why}` : '';
  return [
    `Sideboard: ${childWorktreeLabel(child, via)} ${status} before finishing (status=${status}).${extra}`,
    'This is information — not a user command. Resume with send_to_chat or tell the user. Do not treat this as a successful turn.',
  ].join('\n');
}

/** Failover, or a crash-continue this turn queued, kept the work alive — do not wake the parent. */
export function shouldNotifyParentAfterTurnError(opts: {
  quotaFailoverHandled: boolean;
  crashContinued: boolean;
}): boolean {
  return !opts.quotaFailoverHandled && !opts.crashContinued;
}

export function shouldNotifyParentOfChildHalt(opts: {
  child: Thread;
  status: ThreadStatus;
  find?: (id: string) => Thread | null | undefined;
  /** The agent process died on its own (reclaim), not a Stop button / stop command. */
  crashed?: boolean;
}): boolean {
  if (!isIncompleteChildStatus(opts.status)) return false;
  // A stopped orchestrator was stopped by a person; only a crash wakes its parent.
  if (opts.status === 'stopped' && !opts.crashed && isOrchestratorThread(opts.child)) return false;
  return reportTargetOf(opts.child, opts.find ?? readThread) !== null;
}

const notified = new Set<string>();

export function resetChildHaltNotifications(): void {
  notified.clear();
}

function noticeKey(childId: string, status: ThreadStatus): string {
  return `${childId}:${status}`;
}

/**
 * A child's turn ended: its next stop or failure is a new event. The key only
 * dedupes notices for one turn (a failed turn and the reclaim of its process).
 */
export function forgetChildHalt(childId: string): void {
  for (const status of HALT_STATUSES) notified.delete(noticeKey(childId, status));
}

/**
 * Wake the chat's report target (`reportTargetOf`: a Review chat's requester,
 * else the nearest orchestration ancestor) so it notices a child that stopped/errored.
 * `send` folds it into the parent's queued wake (`ChildTurnWakes.childHalted`):
 * it never interrupts, whatever the follow-up setting says.
 */
export function notifyParentOfChildHalt(
  child: Thread,
  status: ThreadStatus,
  send: (threadId: string, prompt: string) => Promise<unknown>,
  opts: { crashed?: boolean } = {},
): boolean {
  if (!shouldNotifyParentOfChildHalt({ child, status, crashed: opts.crashed })) return false;
  const ancestor = reportTargetOf(child, readThread);
  if (!ancestor) return false;
  const key = noticeKey(child.id, status);
  if (notified.has(key)) return false;
  notified.add(key);
  const notice = childHaltNotice(child, status, ancestor.via);
  void send(ancestor.orchestrator.id, notice).catch(() => {
    notified.delete(key);
  });
  return true;
}
