import { readThread } from '../store/thread-store.js';
import type { Thread, ThreadStatus } from '../types/thread.js';
import { resolveOrchestratorAncestor } from './orchestrator-ancestor.js';

const HALT_STATUSES = new Set<ThreadStatus>(['stopped', 'error', 'broken']);

/** Statuses that mean the child did not finish the requested turn. */
export function isIncompleteChildStatus(status: string): boolean {
  return HALT_STATUSES.has(status as ThreadStatus);
}

export function chatLink(thread: Pick<Thread, 'id' | 'title'>): string {
  const title = thread.title?.trim() || 'Untitled';
  return `[${title}](sideboard://chat/${thread.id})`;
}

/** `child worktree [X](…)`, plus `(via [P](…))` when X reached the coordinator through a worktree parent. */
export function childWorktreeLabel(
  child: Pick<Thread, 'id' | 'title'>,
  via?: Pick<Thread, 'id' | 'title'> | null,
): string {
  const viaText = via ? ` (via ${chatLink(via)})` : '';
  return `child worktree ${chatLink(child)}${viaText}`;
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

/** Failover / crash-continue already kept the work alive — do not wake the parent. */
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
}): boolean {
  if (!isIncompleteChildStatus(opts.status)) return false;
  return resolveOrchestratorAncestor(opts.child, opts.find ?? readThread).ok;
}

const notified = new Set<string>();

export function resetChildHaltNotifications(): void {
  notified.clear();
}

function noticeKey(childId: string, status: ThreadStatus): string {
  return `${childId}:${status}`;
}

/**
 * Wake the nearest orchestration ancestor (see `resolveOrchestratorAncestor`)
 * so it notices a child that stopped/errored while it was not waiting.
 * `send` should honor the user's follow-up setting (steer interrupts; queue
 * waits).
 */
export function notifyParentOfChildHalt(
  child: Thread,
  status: ThreadStatus,
  send: (threadId: string, prompt: string) => Promise<unknown>,
): boolean {
  if (!isIncompleteChildStatus(status)) return false;
  const ancestor = resolveOrchestratorAncestor(child, readThread);
  if (!ancestor.ok) return false;
  const key = noticeKey(child.id, status);
  if (notified.has(key)) return false;
  notified.add(key);
  const notice = childHaltNotice(child, status, ancestor.via);
  void send(ancestor.orchestrator.id, notice).catch(() => {
    notified.delete(key);
  });
  return true;
}
