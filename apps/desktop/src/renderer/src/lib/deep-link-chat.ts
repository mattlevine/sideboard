import { useEffect, useRef, useState } from 'react';

/**
 * Open a chat named by a sideboard://chat/<id> link from another app. The
 * link can arrive before the chat list has loaded (a cold launch), so it waits
 * until `ready`, then opens once.
 */
export function useDeepLinkChat(ready: boolean, open: (chatId: string) => void): void {
  const [chatId, setChatId] = useState<string | null>(null);
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    const off = window.sideboard.onOpenChatLink(setChatId);
    void window.sideboard.takeOpenChatLink().then((id) => {
      if (id) setChatId(id);
    });
    return off;
  }, []);

  useEffect(() => {
    if (!chatId || !ready) return;
    setChatId(null);
    openRef.current(chatId);
  }, [chatId, ready]);
}
