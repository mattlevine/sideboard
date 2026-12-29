import type { CompletionCheck, Thread, ThreadCloud } from '@sideboard-ai/core';
import {
  ATTENTION_LABEL,
  ATTENTION_ORDER,
  chatAttention,
  type Attention,
  type AttentionCause,
  type ChatAttention,
} from './home-board';
import { isPrOwnerChat } from './pr-owner-chats';
import { chatSeenAt, isReviewRequestedChat } from './unread-worktrees';

/**
 * One chat's attention state as the desktop shows it. The chat on screen is
 * being seen, so an unseen turn never makes it ready for review there; a
 * pending review request still does. Failing CI is the workspace's PR
 * owner's state only (`isPrOwnerChat`).
 */
export function chatAttentionView(thread: Thread, opts: { active?: boolean } = {}): ChatAttention {
  return chatAttention(thread, {
    seenAt: opts.active ? null : chatSeenAt(thread),
    reviewRequested: isReviewRequestedChat(thread.id),
    prOwner: isPrOwnerChat(thread.id),
  });
}

/** Most urgent state among chats; the newest wins a tie (its reason is the freshest). */
export function pickUrgent<T extends ChatAttention>(states: T[]): T | null {
  let best: T | null = null;
  for (const state of states) {
    if (!best) {
      best = state;
      continue;
    }
    const rank = ATTENTION_ORDER.indexOf(state.attention) - ATTENTION_ORDER.indexOf(best.attention);
    if (rank < 0 || (rank === 0 && state.at > best.at)) best = state;
  }
  return best;
}

/** A workspace's attention, and the chat it came from (the one a click should open). */
export type GroupAttention = ChatAttention & { chatId: string | null };

/**
 * A workspace row. While one of its chats is open, the row is that chat (a
 * sibling's question must not sit on the row you are looking at); otherwise
 * the group's most urgent chat. `chatId` names that chat.
 */
export function groupAttentionView(
  group: Thread[],
  opts: { active?: boolean; selectedId?: string | null } = {},
): GroupAttention {
  if (opts.active) {
    const open = group.find((t) => t.id === opts.selectedId);
    if (open) return { ...chatAttentionView(open, { active: true }), chatId: open.id };
  }
  const states = group.map((t) => ({ ...chatAttentionView(t, { active: t.id === opts.selectedId }), chatId: t.id }));
  return pickUrgent(states) ?? { attention: 'idle', cause: 'none', reason: '', at: '', chatId: null };
}

/**
 * Which chat a click on a closed workspace opens: the chat behind its state
 * when that state asks for you (needs input, failed, ready for review), else
 * the workspace's usual chat.
 */
export function attentionOpenChatId(state: GroupAttention, fallbackId: string): string {
  const wants = state.attention === 'needs_input' || state.attention === 'failed' || state.attention === 'ready_for_review';
  return wants && state.chatId ? state.chatId : fallbackId;
}

/** Sidebar glyph. One shape per state; the idle slot shows uncommitted git work. */
export type AttentionGlyph =
  | 'needs_input'
  | 'failed'
  | 'ready_for_review'
  | 'working'
  | 'queued'
  | 'dirty'
  | 'archived'
  | 'none';

export function attentionGlyph(state: Pick<ChatAttention, 'attention' | 'cause'>, dirty = false): AttentionGlyph {
  switch (state.attention) {
    case 'needs_input':
    case 'failed':
    case 'ready_for_review':
      return state.attention;
    case 'working':
      return state.cause === 'queued' ? 'queued' : 'working';
    case 'done':
      return state.cause === 'archived' ? 'archived' : 'none';
    default:
      return dirty ? 'dirty' : 'none';
  }
}

/** Accessible text for a glyph: the state word, then the reason. */
export function attentionText(state: Pick<ChatAttention, 'attention' | 'cause' | 'reason'>): string {
  const word = state.cause === 'queued' ? 'Working · queued' : ATTENTION_LABEL[state.attention];
  const reason = state.reason.trim();
  return reason ? `${word} — ${reason}` : word;
}

/**
 * The reason line under a sidebar row or Board card: needs input and failed
 * only, and never when the pull request label already says it ("CI failing").
 */
export function attentionReasonLine(
  state: Pick<ChatAttention, 'attention' | 'cause' | 'reason'>,
  prLabelId?: string | null,
): string {
  if (state.attention !== 'needs_input' && state.attention !== 'failed') return '';
  if (state.cause === 'ci' && prLabelId === 'ci_failing') return '';
  return state.reason.trim();
}

/**
 * A Board chat row's state word in its meta line. Idle and done are the
 * default; only a state worth noticing earns its word. A workspace's only chat
 * skips it: the card's first line already says it.
 */
export function chatMetaStateWord(attention: Attention, solo: boolean): string | null {
  if (solo || attention === 'idle' || attention === 'done') return null;
  return ATTENTION_LABEL[attention].toLowerCase();
}

/**
 * Board header, in the shared words: "2 need input · 1 failed · 3 working ·
 * 10 workspaces". Zeros drop out; the urgent parts carry their state's color.
 */
export function boardMetaParts(
  counts: Record<Attention, number>,
  workspaces: number,
): Array<{ text: string; tone?: 'needs_input' | 'failed' }> {
  return [
    ...(counts.needs_input
      ? [{ text: `${counts.needs_input} need${counts.needs_input === 1 ? 's' : ''} input`, tone: 'needs_input' as const }]
      : []),
    ...(counts.failed ? [{ text: `${counts.failed} failed`, tone: 'failed' as const }] : []),
    ...(counts.working ? [{ text: `${counts.working} working` }] : []),
    { text: `${workspaces} workspace${workspaces === 1 ? '' : 's'}` },
  ];
}

const ORG_CARD_ATTENTION = { blocked: 'needs_input', error: 'failed', running: 'working', idle: 'idle' } as const;

/** An org chart card's state as the shared glyph reads it. */
export function orgCardAttention(
  status: 'blocked' | 'error' | 'running' | 'idle',
  reason?: string | null,
): Pick<ChatAttention, 'attention' | 'cause' | 'reason'> {
  return { attention: ORG_CARD_ATTENTION[status], cause: status === 'running' ? 'running' : 'none', reason: reason?.trim() ?? '' };
}

/** What kind of thing a Needs you row is, inside its group (the group says the state). */
export function needsYouKindLabel(source: AttentionCause, check?: Pick<CompletionCheck, 'criteria'> | null, waits?: ThreadCloud['waits']): string {
  switch (source) {
    case 'cloud':
      return waits === 'script' ? 'Script' : waits === 'update' ? 'Update' : waits === 'plan' ? 'Plan' : waits === 'permission' ? 'Permission' : waits === 'return' ? 'Return' : 'Question';
    case 'permission':
      return 'Permission';
    case 'plan':
      return 'Plan';
    case 'ask_user':
      return 'Question';
    case 'decision':
      return 'Decision';
    case 'ci':
      // The pull request label's words (docs/system/attention.md); the row does not repeat them below.
      return 'CI failing';
    case 'done_when':
      return check?.criteria === 'goal' ? 'Goal' : 'Done-when';
    default:
      return 'Error';
  }
}
