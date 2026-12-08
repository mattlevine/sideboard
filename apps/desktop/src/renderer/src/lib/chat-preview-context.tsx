import { createContext, useContext, type MouseEvent, type ReactNode } from 'react';
import type { WorktreeListBadge } from '@sideboard/home-board';
import type { HoverTriggerProps } from './use-hover-intent';

/**
 * Hover preview for any chat reference. One hook per list, then spread
 * `trigger(chatIdOrRef)` on each row / link / card:
 *
 *   const preview = useChatPreview();
 *   <button {...preview.trigger(chat.id, { prefer: 'right' })} onClick={…}>
 *
 * Without a provider (tests, isolated views) `trigger` returns `{}`.
 * The provider and card live in `components/ChatPreview.tsx`.
 */
export interface ChatPreviewApi {
  /**
   * Hover props for a chat reference. A click on it (capture phase, so the row's own
   * onClick still runs) closes the card, so the chat it opens is not covered.
   */
  trigger(
    ref: string,
    /**
     * `worktree`: a sidebar row — the card adds the workspace's git line, PR control and spend.
     * `prBadge`: that row's path-to-merge badge, so the card shows the same one (as the workspace card does).
     */
    opts?: { prefer?: 'below' | 'right'; worktree?: boolean; prBadge?: WorktreeListBadge | null },
  ): Partial<HoverTriggerProps> & { onClickCapture?: (e: MouseEvent<HTMLElement>) => void };
  /** Open a chat by id or ref (a chat link inside a hover card). */
  open?(ref: string): void;
  /** Close the open card now (its anchor moved, e.g. the Org chart panned or zoomed). */
  close?(): void;
}

export const NOOP_CHAT_PREVIEW: ChatPreviewApi = { trigger: () => ({}) };
export const ChatPreviewContext = createContext<ChatPreviewApi>(NOOP_CHAT_PREVIEW);

export function useChatPreview(): ChatPreviewApi {
  return useContext(ChatPreviewContext);
}

/** Inside a card: chat links there navigate, they do not stack previews. */
export function NoChatPreview({ children }: { children: ReactNode }) {
  return <ChatPreviewContext.Provider value={NOOP_CHAT_PREVIEW}>{children}</ChatPreviewContext.Provider>;
}

