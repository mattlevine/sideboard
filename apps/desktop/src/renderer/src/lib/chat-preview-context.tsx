import { createContext, useContext, type ReactNode } from 'react';
import type { Thread } from '@sideboard-ai/core';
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
  /** Open the chat read-only beside the current one. */
  peek?(ref: string): void;
}

export const NOOP_CHAT_PREVIEW: ChatPreviewApi = { trigger: () => ({}) };
export const ChatPreviewContext = createContext<ChatPreviewApi>(NOOP_CHAT_PREVIEW);

export function useChatPreview(): ChatPreviewApi {
  return useContext(ChatPreviewContext);
}

/** Inside a card or Peek: chat links there navigate, they do not stack previews. */
export function NoChatPreview({ children }: { children: ReactNode }) {
  return <ChatPreviewContext.Provider value={NOOP_CHAT_PREVIEW}>{children}</ChatPreviewContext.Provider>;
}

/**
 * Peek: one chat read-only beside the current one. ThreadPanel hosts it in
 * the side column slot (`useChatPeekSlot`); with no chat open (Board, Needs
 * you) the provider shows it as a right-edge overlay instead.
 */
export interface ChatPeekState {
  peekId: string | null;
  peek(ref: string): void;
  close(): void;
  /** Navigate to the chat (closes the peek). Accepts an id or a chat ref. */
  open(ref: string): void;
  threadFor(id: string): Thread | null;
  /** A mounted slot means the provider does not draw the overlay. */
  registerSlot(): () => void;
}

export const ChatPeekContext = createContext<ChatPeekState>({
  peekId: null,
  peek: () => undefined,
  close: () => undefined,
  open: () => undefined,
  threadFor: () => null,
  registerSlot: () => () => undefined,
});
