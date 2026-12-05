import { createContext, useContext, type ReactNode } from 'react';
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
  trigger(ref: string, opts?: { prefer?: 'below' | 'right' }): Partial<HoverTriggerProps>;
  /** Open a chat by id or ref (a chat link inside a hover card). */
  open?(ref: string): void;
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

