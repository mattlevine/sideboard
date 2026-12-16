import { useEffect, useRef, useState } from 'react';

type AttentionOpen = { chatId: string | null };

/**
 * Open what a clicked desktop notification names: its chat, or Needs you for
 * a burst. Main holds the request until this takes it (`takeOpenAttention`),
 * so a click that recreated a closed window still lands once the chat list
 * has loaded (`ready`), the same handoff as `useDeepLinkChat`.
 */
export function useOpenAttention(
  ready: boolean,
  openChat: (chatId: string) => void,
  openNeedsYou: () => void,
): void {
  const [request, setRequest] = useState<AttentionOpen | null>(null);
  const handlers = useRef({ openChat, openNeedsYou });
  handlers.current = { openChat, openNeedsYou };

  useEffect(() => {
    const take = () =>
      void window.sideboard.takeOpenAttention?.().then((next) => {
        if (next) setRequest(next);
      });
    const off = window.sideboard.onOpenAttention?.(take);
    take();
    return off;
  }, []);

  useEffect(() => {
    if (!request || !ready) return;
    setRequest(null);
    if (request.chatId) handlers.current.openChat(request.chatId);
    else handlers.current.openNeedsYou();
  }, [request, ready]);
}
