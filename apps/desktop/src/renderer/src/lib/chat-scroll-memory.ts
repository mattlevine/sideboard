/**
 * Per-chat transcript scroll for the desktop session. ThreadPanel unmounts
 * when you leave a chat, so the position lives outside React (same as
 * composer drafts in `composer-draft.ts`).
 */
export interface ChatScrollSnapshot {
  /** Following the latest message (within the pin threshold). */
  pinned: boolean;
  scrollTop: number;
}

const byChat = new Map<string, ChatScrollSnapshot>();

export function rememberChatScroll(threadId: string, snap: ChatScrollSnapshot): void {
  byChat.set(threadId, snap);
}

export function recallChatScroll(threadId: string): ChatScrollSnapshot | undefined {
  return byChat.get(threadId);
}

export function forgetChatScroll(threadId: string): void {
  byChat.delete(threadId);
}

/**
 * Where to put the transcript when a chat remounts.
 * - `bottom`: no memory, or it was following the latest message.
 * - a number: the exact saved `scrollTop`, once the content is tall enough.
 * - `wait`: the full transcript has not rendered yet (slim list row first).
 */
export function restoreScrollTarget(
  snap: ChatScrollSnapshot | undefined,
  el: { scrollHeight: number; clientHeight: number },
): 'bottom' | 'wait' | number {
  if (!snap || snap.pinned) return 'bottom';
  const maxTop = el.scrollHeight - el.clientHeight;
  if (maxTop < snap.scrollTop) return 'wait';
  return snap.scrollTop;
}
