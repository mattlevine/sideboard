import { useCallback, useEffect, useRef, useState } from 'react';
import { BackIcon, ForwardIcon } from '../components/Icons';
import {
  EMPTY_CHAT_HISTORY,
  canMoveChatHistory,
  chatHistoryKey,
  moveChatHistory,
  visitChat,
} from './chat-history';

/** ⌘[ in the file editor / terminal is theirs (outdent, readline). */
function ownsBracketKeys(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest('.monaco-editor, .xterm'));
}

/**
 * Back / Forward between chats. Records every chat the main view shows,
 * however you got there (sidebar, link, board, Needs you). The transcript
 * puts itself back at its saved scroll position (`chat-scroll-memory`).
 */
export function useChatHistoryNav(input: {
  selectedId: string | null;
  inChat: boolean;
  exists: (id: string) => boolean;
  open: (id: string) => void;
}) {
  const { selectedId, inChat } = input;
  const [history, setHistory] = useState(EMPTY_CHAT_HISTORY);
  const historyRef = useRef(history);
  historyRef.current = history;
  const latest = useRef(input);
  latest.current = input;
  /** The id Back/Forward just opened — that visit is a move, not a new entry. */
  const moving = useRef<string | null>(null);

  useEffect(() => {
    if (!inChat || !selectedId) return;
    if (moving.current === selectedId) {
      moving.current = null;
      return;
    }
    moving.current = null;
    setHistory((h) => visitChat(h, selectedId));
  }, [inChat, selectedId]);

  const go = useCallback((dir: -1 | 1) => {
    const moved = moveChatHistory(historyRef.current, dir, latest.current.exists, latest.current.inChat);
    if (!moved) return;
    moving.current = moved.id;
    historyRef.current = moved.history;
    setHistory(moved.history);
    latest.current.open(moved.id);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const dir = chatHistoryKey(e);
      if (dir == null || e.defaultPrevented || ownsBracketKeys(e.target)) return;
      e.preventDefault();
      go(dir);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [go]);

  const canBack = canMoveChatHistory(history, -1, input.exists, inChat);
  const canForward = canMoveChatHistory(history, 1, input.exists, inChat);
  const buttons = (
    <div className="chat-history-nav">
      <button type="button" className="sidebar-toggle" disabled={!canBack} title="Back (⌘[)" aria-label="Back to the previous chat" onClick={() => go(-1)}>
        <BackIcon />
      </button>
      <button type="button" className="sidebar-toggle" disabled={!canForward} title="Forward (⌘])" aria-label="Forward to the next chat" onClick={() => go(1)}>
        <ForwardIcon />
      </button>
    </div>
  );
  return { canBack, canForward, back: () => go(-1), forward: () => go(1), buttons };
}
