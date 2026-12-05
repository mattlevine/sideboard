/**
 * Back / Forward between chats for the desktop session (⌘[ / ⌘]).
 * Browser-style: visiting a chat after going back drops the forward stack.
 * Pure so the navigation rules are unit-tested.
 */
export interface ChatHistory {
  entries: string[];
  index: number;
}

export const EMPTY_CHAT_HISTORY: ChatHistory = { entries: [], index: -1 };
const MAX_ENTRIES = 100;

/** Record a visit. Re-visiting the current chat is a no-op. */
export function visitChat(h: ChatHistory, id: string): ChatHistory {
  if (!id || h.entries[h.index] === id) return h;
  const entries = [...h.entries.slice(0, h.index + 1), id];
  const overflow = Math.max(0, entries.length - MAX_ENTRIES);
  return { entries: entries.slice(overflow), index: entries.length - 1 - overflow };
}

function step(
  h: ChatHistory,
  dir: -1 | 1,
  exists: (id: string) => boolean,
  inChat: boolean,
): number | null {
  // On Board / Needs you you are not on entries[index]; Back returns to it first.
  const from = !inChat && dir === -1 ? h.index + 1 : h.index;
  const here = inChat ? h.entries[h.index] : undefined;
  for (let i = from + dir; i >= 0 && i < h.entries.length; i += dir) {
    const id = h.entries[i];
    if (id && id !== here && exists(id)) return i;
  }
  return null;
}

/**
 * Move back or forward, skipping chats that were archived since. `inChat`
 * false (Board, Needs you): Back opens the chat you just left, not the one before it.
 */
export function moveChatHistory(
  h: ChatHistory,
  dir: -1 | 1,
  exists: (id: string) => boolean = () => true,
  inChat = true,
): { history: ChatHistory; id: string } | null {
  const i = step(h, dir, exists, inChat);
  if (i == null) return null;
  return { history: { ...h, index: i }, id: h.entries[i]! };
}

export function canMoveChatHistory(
  h: ChatHistory,
  dir: -1 | 1,
  exists: (id: string) => boolean = () => true,
  inChat = true,
): boolean {
  return step(h, dir, exists, inChat) != null;
}

/** ⌘[ / ⌘] (Ctrl on other platforms). Not while typing with Shift/Alt chords. */
export function chatHistoryKey(e: {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}): -1 | 1 | null {
  if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return null;
  if (e.key === '[') return -1;
  if (e.key === ']') return 1;
  return null;
}
