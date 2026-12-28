import { lastAssistantMessageText } from '../agents/message-parts.js';
import { resolveOrchestratorAncestor, type AncestorNode } from '../orchestrator/orchestrator-ancestor.js';
import type { AgentBlockSource } from '../types/agent-block.js';
import type { CompletionCheck } from '../types/completion-check.js';
import type { MessagePart, Thread } from '../types/thread.js';
import { REVIEW_TAB_TITLE } from '../review/review-write-gate.js';
import { personNeedsYouBlock } from './agent-block-view.js';
import { doneWhenAsk } from './completion-view.js';
import { isClosedPrState, isMergedPrState, isOpenPrState } from './pr-state.js';

/**
 * What a chat needs from the person, as one value. Every surface reads this:
 * Needs you, the sidebar glyphs, the Board header, the dock badge, desktop
 * notifications, the phone list and phone pushes. Definitions and glyphs:
 * docs/system/attention.md.
 */
export type Attention =
  | 'needs_input'
  | 'failed'
  | 'ready_for_review'
  | 'working'
  | 'idle'
  | 'done';

/** Most urgent first. Sorting and rollups use this order. */
export const ATTENTION_ORDER: readonly Attention[] = [
  'needs_input',
  'failed',
  'ready_for_review',
  'working',
  'idle',
  'done',
];

/** The one word for each state, on every surface. */
export const ATTENTION_LABEL: Record<Attention, string> = {
  needs_input: 'Needs input',
  failed: 'Failed',
  ready_for_review: 'Ready for review',
  working: 'Working',
  idle: 'Idle',
  done: 'Done',
};

/** Why a chat is in its state. Surfaces word a row from this, never from raw status. */
export type AttentionCause =
  | Exclude<AgentBlockSource, 'reported'>
  | 'error'
  | 'ci'
  | 'done_when'
  | 'turn'
  | 'review_requested'
  /** It waits on the person in the cloud (`Thread.cloud`). */
  | 'cloud'
  | 'running'
  | 'queued'
  | 'archived'
  | 'merged'
  | 'closed'
  | 'none';

export type ChatAttention = {
  attention: Attention;
  cause: AttentionCause;
  /** One line: the question, the error, or the latest reply. Empty when there is nothing to say. */
  reason: string;
  /** When the chat entered this state (ISO). Sorts rows newest first. */
  at: string;
  /** The cloud has this chat's work right now: surfaces mark the one agent "Cloud". */
  cloud?: true;
};

export type AttentionThread = Pick<
  Thread,
  | 'id'
  | 'status'
  | 'agentBlock'
  | 'dismissedQuestionSignature'
  | 'lastError'
  | 'createdAt'
  | 'updatedAt'
  | 'prUrl'
  | 'prState'
  | 'prChecksFailed'
  | 'stop'
  | 'completionCheck'
  | 'cloud'
> & {
  messages?: Array<{ role: string; ts?: string; text?: string; origin?: string; parts?: MessagePart[] }>;
};

export type AttentionContext = {
  /**
   * When the person last had this chat open (desktop or phone). `null` or
   * omitted: the caller does not track it, so no turn counts as unseen.
   */
  seenAt?: string | null;
  /** GitHub lists this chat's pull request under `review-requested:@me`. */
  reviewRequested?: boolean;
  /**
   * `false`: another chat in this workspace owns its pull request
   * ({@link prNonOwnerIds}), so failing CI is that chat's state, not this one's.
   * Omitted: this chat is the owner (a workspace with one chat).
   */
  prOwner?: boolean;
  /**
   * `false`: ignore the completion check's verdict. The notification watch reads
   * states this way and alerts on the verdict by its own key (`doneWhenAlertNotes`),
   * so a later question or failure on that chat is still a change.
   */
  doneWhen?: boolean;
};

/** Collapse whitespace so a reason fits on one line. */
export function attentionOneLine(text: string, max = 200): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1).trimEnd()}…` : flat;
}

/** Timestamp of the newest agent message, or null when the agent has not replied. */
export function latestAgentReplyAt(thread: Pick<AttentionThread, 'messages'>): string | null {
  let max = '';
  for (const m of thread.messages ?? []) {
    if (m.role === 'agent' && typeof m.ts === 'string' && m.ts > max) max = m.ts;
  }
  return max || null;
}

/** The newest agent reply, as one line. Empty when the agent has not replied. */
export function latestAgentReplyText(thread: Pick<AttentionThread, 'messages'>): string {
  const messages = thread.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'agent') continue;
    const text = lastAssistantMessageText(m.parts) || m.text?.trim() || '';
    if (text) return attentionOneLine(text);
  }
  return '';
}

/**
 * Why a chat failed, in one line. `lastError` when it is set. When the
 * orchestrator cleared it because the turn's stored message already explains
 * the failure, the failure from that message (the failed turn's, after the
 * last user message), in this order:
 * 1. the failure appended after the reply (`turnFailChatText` stores
 *    `${reply}\n\n${failure}` while the text part holds only the reply);
 * 2. a failed tool part that ends the turn;
 * 3. the stored text when it is not the reply (the failure alone);
 * 4. the last text, when it is itself the explanation.
 */
export function failureReason(thread: Pick<AttentionThread, 'lastError' | 'messages'>): string {
  const recorded = thread.lastError?.trim();
  if (recorded) return attentionOneLine(recorded);
  return recoveredFailure(thread) ?? 'Stopped with an error';
}

/** Steps 1–4 of {@link failureReason}: the failure the failed turn's message holds, or null. */
export function recoveredFailure(thread: Pick<AttentionThread, 'messages'>): string | null {
  const failed = failedTurnMessage(thread);
  if (!failed) return null;
  const stored = failed.text?.trim() ?? '';
  const said = lastAssistantMessageText(failed.parts);
  if (stored && said) {
    const at = stored.lastIndexOf(said);
    const appended = at >= 0 ? stored.slice(at + said.length).trim() : '';
    if (appended) return attentionOneLine(appended);
  }
  const last = failed.parts?.at(-1);
  if (last?.type === 'tool' && last.status === 'error') {
    const why = (last.result || last.description || last.name || '').trim();
    if (why) return attentionOneLine(why);
  }
  if (stored && (!said || !stored.includes(said))) return attentionOneLine(stored);
  return said ? attentionOneLine(said) : null;
}

/** The failed turn's agent message: the newest agent message after the last user message. */
function failedTurnMessage(thread: Pick<AttentionThread, 'messages'>) {
  const messages = thread.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'user') return null;
    if (m.role === 'agent' && (m.text?.trim() || m.parts?.length)) return m;
  }
  return null;
}

/**
 * True when the latest finished turn has a reply the person has not seen:
 * its newest agent message is later than `seenAt`. A turn still running is
 * never unseen (it has not finished).
 */
export function hasUnseenTurn(thread: AttentionThread, seenAt: string | null | undefined): boolean {
  if (!seenAt) return false;
  if (thread.status === 'running' || thread.status === 'queued') return false;
  const replyAt = latestAgentReplyAt(thread);
  return replyAt != null && replyAt > seenAt;
}

/**
 * The completion check gave up on this chat's open pull request and left it to
 * the person: a `limit` verdict on the worker chat that they have not sent a
 * turn to since. Merged or closed ends it. `error` never counts (Proof only).
 */
export function unmetDoneWhen(
  thread: Pick<AttentionThread, 'id' | 'status' | 'prUrl' | 'prState' | 'completionCheck'>,
): CompletionCheck | null {
  const check = thread.completionCheck;
  if (!check || check.status !== 'limit' || check.answeredAt) return null;
  if (check.workerThreadId !== thread.id || thread.status === 'archived') return null;
  if (!isOpenPrState(thread.prUrl, thread.prState)) return null;
  return prIdentity(thread.prUrl) === prIdentity(check.prUrl) ? check : null;
}

/**
 * The attention state of one chat. First match wins:
 *
 * 1. `done`: archived.
 * 2. `needs_input`: the person must answer (ask_user, plan approval, a
 *    permission prompt, an artifact/form decision). A `reported` wake is for
 *    the orchestrator, not the person, and does not count.
 *    A question, script or update waiting in the cloud (`Thread.cloud`) is
 *    `needs_input` too, and a turn running there is `working`: both come before
 *    this Mac's own older error, which the cloud is past.
 * 3. `failed`: the agent stopped with an error (`status` error / broken),
 *    or its process died (`stopped` with a `crash` stop record). An
 *    intentional stop (`stop.kind` 'stop') is not a failure.
 * 4. `needs_input`: an unanswered `limit` completion verdict on the open pull
 *    request ({@link unmetDoneWhen}). Above working: only the person's own
 *    turn answers it.
 * 5. `working`: running or queued.
 * 6. `failed`: the open pull request's CI is failing (`prChecksFailed`),
 *    on the workspace's PR owner only (`ctx.prOwner`). Its other chats keep
 *    the quiet PR label.
 * 7. `done`: the pull request merged or closed.
 * 8. `ready_for_review`: your review is requested on its pull request, or
 *    the latest finished turn is unseen (see {@link hasUnseenTurn}).
 * 9. `idle`.
 */
export function chatAttention(thread: AttentionThread, ctx: AttentionContext = {}): ChatAttention {
  if (thread.status === 'archived') return { attention: 'done', cause: 'archived', reason: '', at: thread.updatedAt };

  const block = personNeedsYouBlock(thread);
  if (block && block.source !== 'reported') {
    return { attention: 'needs_input', cause: block.source, reason: attentionOneLine(block.reason), at: block.at };
  }

  const cloud = thread.cloud;
  if (cloud?.waits) return { attention: 'needs_input', cause: 'cloud', reason: attentionOneLine(cloud.reason ?? ''), at: cloud.at, ...(cloud.here ? {} : { cloud: true as const }) };
  if (cloud?.working) return { attention: 'working', cause: 'running', reason: '', at: cloud.at, cloud: true };

  if (thread.status === 'error' || thread.status === 'broken') {
    return { attention: 'failed', cause: 'error', reason: failureReason(thread), at: thread.updatedAt };
  }
  if (thread.status === 'stopped' && thread.stop?.kind === 'crash') {
    const reason = thread.stop.reason?.trim() || thread.lastError?.trim() || '';
    return { attention: 'failed', cause: 'error', reason: attentionOneLine(reason || 'The agent process died'), at: thread.stop.at || thread.updatedAt };
  }

  const unmet = ctx.doneWhen === false ? null : unmetDoneWhen(thread);
  if (unmet) {
    const reason = attentionOneLine(doneWhenAsk(unmet)); // the decision, not a miss written for the agent
    return { attention: 'needs_input', cause: 'done_when', reason, at: unmet.at };
  }

  if (thread.status === 'running' || thread.status === 'queued') {
    return { attention: 'working', cause: thread.status, reason: '', at: thread.updatedAt };
  }

  if (thread.prChecksFailed === true && ctx.prOwner !== false && isOpenPrState(thread.prUrl, thread.prState)) {
    return { attention: 'failed', cause: 'ci', reason: 'CI failing', at: thread.updatedAt };
  }

  if (isMergedPrState(thread.prUrl, thread.prState)) {
    return { attention: 'done', cause: 'merged', reason: '', at: thread.updatedAt };
  }
  if (isClosedPrState(thread.prUrl, thread.prState)) {
    return { attention: 'done', cause: 'closed', reason: '', at: thread.updatedAt };
  }

  // The review snapshot only lists open PRs; the chat's own PR fields may not have synced yet.
  if (ctx.reviewRequested) {
    return { attention: 'ready_for_review', cause: 'review_requested', reason: 'Review requested', at: thread.updatedAt };
  }
  if (hasUnseenTurn(thread, ctx.seenAt)) {
    return {
      attention: 'ready_for_review',
      cause: 'turn',
      reason: latestAgentReplyText(thread),
      at: latestAgentReplyAt(thread) ?? thread.updatedAt,
    };
  }

  return { attention: 'idle', cause: 'none', reason: '', at: thread.updatedAt };
}

export type PrOwnerThread = Pick<Thread, 'id' | 'status' | 'createdAt' | 'title' | 'reviewRequestedBy' | 'prUrl'> &
  Partial<Pick<Thread, 'prOwnerThreadId'>>;

/** A review chat: the Review tab, or one an orchestrator's `request_review` opened. */
export function isReviewChat(thread: Pick<PrOwnerThread, 'title' | 'reviewRequestedBy'>): boolean {
  return (thread.title ?? '').trim() === REVIEW_TAB_TITLE || Boolean(thread.reviewRequestedBy?.trim());
}

/**
 * One pull request, however its URL is written: `owner/repo#number` for a
 * GitHub PR URL, else the URL without query, hash or trailing slash. Empty
 * when there is no URL.
 */
export function prIdentity(prUrl: string | null | undefined): string {
  const raw = (prUrl ?? '').trim();
  if (!raw) return '';
  try {
    const url = new URL(raw);
    const m = /^\/([^/]+)\/([^/]+)\/pull\/(\d+)(?:\/|$)/.exec(url.pathname);
    if (m) return `${m[1]!.toLowerCase()}/${m[2]!.toLowerCase()}#${m[3]}`;
    return `${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return raw.replace(/[?#].*$/, '').replace(/\/+$/, '');
  }
}

const byAge = (a: PrOwnerThread, b: PrOwnerThread) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);

/**
 * The chat that speaks for a pull request, among the chats that carry it
 * (chats without its `prUrl` are never picked):
 * 1. the recorded owner (`prOwnerThreadId`: Land, or the chat whose turn opened
 *    it), while it is live and carries the PR;
 * 2. else the oldest live chat that is not a review chat (forks and new tabs are
 *    younger, so the worker wins);
 * 3. else the oldest live chat. `null` when no live chat carries it.
 */
export function prOwnerOf<T extends PrOwnerThread>(group: readonly T[]): T | null {
  const live = group.filter((t) => t.status !== 'archived' && prIdentity(t.prUrl)).sort(byAge);
  for (const t of live) {
    const recorded = t.prOwnerThreadId?.trim();
    const owner = recorded ? live.find((c) => c.id === recorded) : undefined;
    if (owner) return owner;
  }
  return live.find((t) => !isReviewChat(t)) ?? live[0] ?? null;
}

/**
 * Chats that carry a pull request and are not its owner ({@link prOwnerOf}).
 * A PR is one fact, so its failing CI is one Needs you row, one red chat and
 * one notification: the owner's. Chats are grouped by PR identity
 * ({@link prIdentity}), so a fork into another checkout that kept the URL is
 * the same PR. A chat without a PR URL has no CI alert and is never grouped
 * (a checkout path would only matter for it). Pass `prOwner: !set.has(id)` to
 * {@link chatAttention}. Decided 2026-12-18 (docs/system/attention.md).
 */
export function prNonOwnerIds(threads: readonly PrOwnerThread[]): Set<string> {
  const groups = new Map<string, PrOwnerThread[]>();
  for (const t of threads) {
    const key = prIdentity(t.prUrl);
    if (!key || t.status === 'archived') continue;
    const list = groups.get(key) ?? [];
    list.push(t);
    groups.set(key, list);
  }
  const out = new Set<string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const owner = prOwnerOf(group);
    for (const t of group) if (t.id !== owner?.id) out.add(t.id);
  }
  return out;
}

/** A CI alert's identity: the PR and the head commit that failed. */
export function ciAlertKey(thread: Pick<Thread, 'prUrl'> & Partial<Pick<Thread, 'prHeadSha'>>): string {
  return `${prIdentity(thread.prUrl)}@${thread.prHeadSha?.trim() ?? ''}`;
}

/** The most urgent state in a group (a workspace's chats, an orchestrator's tree). */
export function rollupAttention(states: Iterable<Attention>): Attention {
  let best = ATTENTION_ORDER.length - 1;
  let any = false;
  for (const state of states) {
    any = true;
    const at = ATTENTION_ORDER.indexOf(state);
    if (at >= 0 && at < best) best = at;
  }
  return any ? ATTENTION_ORDER[best]! : 'idle';
}

/** True for the states Needs you always lists, and that notify and count on the dock. */
export function isUrgentAttention(attention: Attention): boolean {
  return attention === 'needs_input' || attention === 'failed';
}

/** Chat counts per state. */
export function countAttention(states: Iterable<Attention>): Record<Attention, number> {
  const out: Record<Attention, number> = {
    needs_input: 0,
    failed: 0,
    ready_for_review: 0,
    working: 0,
    idle: 0,
    done: 0,
  };
  for (const state of states) out[state] += 1;
  return out;
}

/**
 * Board header / summary line in the shared vocabulary, urgent first, zeros
 * dropped: "2 need input · 1 failed · 3 working".
 */
export function attentionSummary(counts: Record<Attention, number>): string {
  const parts: string[] = [];
  if (counts.needs_input) parts.push(`${counts.needs_input} need${counts.needs_input === 1 ? 's' : ''} input`);
  if (counts.failed) parts.push(`${counts.failed} failed`);
  if (counts.working) parts.push(`${counts.working} working`);
  return parts.join(' · ');
}

/**
 * True when this chat's turns go to an orchestrator above it, which reviews
 * them. Needs you then lists it only when it needs input or failed; its
 * finished turns are the orchestrator's to read.
 */
export function reportsToOrchestrator<T extends AncestorNode>(
  thread: T,
  find: (id: string) => T | null | undefined,
): boolean {
  return resolveOrchestratorAncestor(thread, find).ok;
}
