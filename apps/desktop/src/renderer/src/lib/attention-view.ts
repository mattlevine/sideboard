import type { Thread } from '@sideboard-ai/core';
import {
  ATTENTION_LABEL,
  ATTENTION_ORDER,
  chatAttention,
  type Attention,
  type ChatAttention,
} from './home-board';
import { chatSeenAt } from './unread-worktrees';

/**
 * One chat's attention state as the desktop shows it. The chat on screen is
 * being seen, so it is never ready for review.
 */
export function chatAttentionView(thread: Thread, opts: { active?: boolean } = {}): ChatAttention {
  return chatAttention(thread, { seenAt: opts.active ? null : chatSeenAt(thread) });
}

/** Most urgent state among chats; the newest wins a tie (its reason is the freshest). */
export function pickUrgent(states: ChatAttention[]): ChatAttention | null {
  let best: ChatAttention | null = null;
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

/**
 * A workspace row. While one of its chats is open, the row is that chat (a
 * sibling's question must not sit on the row you are looking at); otherwise
 * the group's most urgent chat.
 */
export function groupAttentionView(
  group: Thread[],
  opts: { active?: boolean; selectedId?: string | null } = {},
): ChatAttention {
  if (opts.active) {
    const open = group.find((t) => t.id === opts.selectedId);
    if (open) return chatAttentionView(open, { active: true });
  }
  return (
    pickUrgent(group.map((t) => chatAttentionView(t, { active: t.id === opts.selectedId }))) ?? {
      attention: 'idle',
      cause: 'none',
      reason: '',
      at: '',
    }
  );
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
