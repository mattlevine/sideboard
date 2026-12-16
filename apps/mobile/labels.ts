/** Same states and words as the desktop (docs/system/attention.md). */
export type PhoneAttention = 'needs_input' | 'failed' | 'ready_for_review' | 'working' | 'idle' | 'done';

export function historyCount(total: number, filtered: boolean): string {
  if (filtered) return total === 1 ? '1 match' : `${total} matches`;
  return total === 1 ? '1 archived chat' : `${total} archived chats`;
}

/** The desktop's words for a raw status, for Macs that do not send `attention` yet. */
export function agentStatus(status: string): string {
  if (status === 'running' || status === 'queued') return 'Working';
  if (status === 'error' || status === 'broken') return 'Failed';
  if (status === 'stopped') return 'Stopped';
  return 'Idle';
}

type RowStatusChat = { status: string; lastError?: string; attention?: string; needsYou?: boolean; blockedReason?: string };

/**
 * A chat row's status line in the shared attention words, or null when the
 * row needs none. A failed row in Needs you already shows its reason above,
 * so its line is just "Failed". A stopped chat shows its reason: the Mac
 * sends a stopped chat's lastError only when it is a real reason (a
 * `stop_chat` note), never a canned "Stopped by the user".
 */
export function rowStatus(chat: RowStatusChat): { text: string; dot: 'dotReady' | 'dotErr' | 'dotOff' } | null {
  const state = chat.attention ?? (chat.status === 'running' || chat.status === 'queued' ? 'working' : chat.status === 'error' || chat.status === 'broken' ? 'failed' : null);
  if (state === 'working') return { text: 'Working', dot: 'dotOff' };
  if (state === 'failed') {
    const reason = chat.needsYou && chat.blockedReason ? '' : chat.lastError || chat.blockedReason || '';
    return { text: reason ? `Failed · ${reason}` : 'Failed', dot: 'dotErr' };
  }
  if (state === 'ready_for_review') return { text: 'Ready for review', dot: 'dotReady' };
  return chat.status === 'stopped' && chat.lastError ? { text: `Stopped · ${chat.lastError}`, dot: 'dotOff' } : null;
}

/** A Needs you row's stripe: red when it failed, amber when it needs input (the desktop's colors). */
export function rowStripe(chat: { needsYou?: boolean; attention?: string; status: string }): 'failed' | 'needs_input' | null {
  if (!chat.needsYou) return null;
  if (chat.attention === 'failed' || (!chat.attention && (chat.status === 'error' || chat.status === 'broken'))) return 'failed';
  return 'needs_input';
}

/** The red Stopped note at the end of a chat: only while it is still failed or stopped, never over a new reply. */
export function showsStopNotice(chat: { status: string; lastError?: string }): boolean {
  return Boolean(chat.lastError) && ['error', 'broken', 'stopped'].includes(chat.status);
}

export function desktopStatus(desktop: { expired: boolean; online: boolean | null }): string {
  if (desktop.expired) return 'Pair again';
  if (desktop.online === null) return 'Checking…';
  return desktop.online ? 'Online' : 'Offline';
}

/** Same composer hints as the desktop, without the chat title. */
export function composerPlaceholder(input: {
  orchestration: boolean;
  status?: string;
  /** Mac Settings → Advanced. Omitted before the sidebar arrives; steer is the default. */
  followUp?: 'steer' | 'queue';
}): string {
  if (input.status === 'running' || input.status === 'queued') {
    return input.followUp === 'queue'
      ? 'Queued when you send…'
      : 'Steer — send now to add to the chat…';
  }
  // One line on a phone. The desktop placeholder wraps here.
  if (input.orchestration) return 'Describe a goal to plan and run';
  return 'Ask for a change or run /commands';
}

export function onMac(screen: string): boolean {
  return screen === 'chat' || screen === 'agents' || screen === 'history';
}

/** Same marks and words as the desktop sidebar (docs/system/attention.md). */
export type WorktreeIconKind = 'needs_input' | 'failed' | 'ready_for_review' | 'working' | 'queued' | 'archived' | 'idle';

export const WORKTREE_KIND_LABEL: Record<WorktreeIconKind, string> = {
  needs_input: 'Needs input',
  failed: 'Failed',
  ready_for_review: 'Ready for review',
  working: 'Working',
  queued: 'Working · queued',
  archived: 'Archived',
  idle: 'Idle',
};

/** Most urgent first, the desktop's order. */
const ORDER: WorktreeIconKind[] = ['needs_input', 'failed', 'ready_for_review', 'working', 'queued', 'idle', 'archived'];

function chatKind(chat: { status: string; needsYou?: boolean; attention?: string }): WorktreeIconKind {
  switch (chat.attention) {
    case 'needs_input':
    case 'failed':
    case 'ready_for_review':
      return chat.attention;
    case 'working':
      return chat.status === 'queued' ? 'queued' : 'working';
    case 'idle':
      return 'idle';
    case 'done':
      return chat.status === 'archived' ? 'archived' : 'idle';
  }
  // A Mac that does not send `attention` yet.
  if (chat.status === 'error' || chat.status === 'broken') return 'failed';
  if (chat.needsYou) return 'needs_input';
  if (chat.status === 'running') return 'working';
  if (chat.status === 'queued') return 'queued';
  if (chat.status === 'archived') return 'archived';
  return 'idle';
}

/** The workspace's most urgent chat, the same rollup as the desktop row. */
export function worktreeStatusKind(
  chats: { status: string; needsYou?: boolean; attention?: string }[],
): WorktreeIconKind {
  if (chats.length === 0) return 'idle';
  const kinds = chats.map(chatKind);
  if (kinds.every((kind) => kind === 'archived')) return 'archived';
  for (const kind of ORDER) if (kinds.includes(kind)) return kind;
  return 'idle';
}

