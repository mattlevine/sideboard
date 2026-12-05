import { describe, expect, it } from 'vitest';
import {
  EMPTY_CHAT_HISTORY,
  canMoveChatHistory,
  chatHistoryKey,
  moveChatHistory,
  visitChat,
} from './chat-history';

function visits(...ids: string[]) {
  return ids.reduce(visitChat, EMPTY_CHAT_HISTORY);
}

describe('chat history', () => {
  it('goes back and forward through visited chats', () => {
    let h = visits('a', 'b', 'c');
    expect(canMoveChatHistory(h, 1)).toBe(false);
    const back = moveChatHistory(h, -1)!;
    expect(back.id).toBe('b');
    h = back.history;
    expect(moveChatHistory(h, -1)!.id).toBe('a');
    const fwd = moveChatHistory(h, 1)!;
    expect(fwd.id).toBe('c');
  });

  it('does not record the same chat twice in a row', () => {
    expect(visits('a', 'a', 'b', 'b').entries).toEqual(['a', 'b']);
  });

  it('visiting a chat after going back drops the forward stack', () => {
    const back = moveChatHistory(visits('a', 'b', 'c'), -1)!.history;
    const h = visitChat(back, 'd');
    expect(h.entries).toEqual(['a', 'b', 'd']);
    expect(canMoveChatHistory(h, 1)).toBe(false);
    expect(moveChatHistory(h, -1)!.id).toBe('b');
  });

  it('skips chats that were archived since', () => {
    const h = visits('a', 'gone', 'c');
    const back = moveChatHistory(h, -1, (id) => id !== 'gone');
    expect(back!.id).toBe('a');
    expect(canMoveChatHistory(visits('gone', 'c'), -1, (id) => id !== 'gone')).toBe(false);
  });

  it('returns null at either end', () => {
    expect(moveChatHistory(EMPTY_CHAT_HISTORY, -1)).toBeNull();
    expect(moveChatHistory(visits('a'), -1)).toBeNull();
  });

  it('Back from Board / Needs you opens the chat you just left first', () => {
    const h = visits('a', 'b'); // on b, then Board
    expect(canMoveChatHistory(h, -1, undefined, false)).toBe(true);
    const back = moveChatHistory(h, -1, undefined, false)!;
    expect(back.id).toBe('b');
    expect(back.history.index).toBe(1);
    // Back again, now in b: a.
    expect(moveChatHistory(back.history, -1)!.id).toBe('a');
    // Left chat archived since: fall through to the one before it.
    expect(moveChatHistory(h, -1, (id) => id !== 'b', false)!.id).toBe('a');
    // Only one chat visited: Back from Board still returns to it.
    expect(moveChatHistory(visits('a'), -1, undefined, false)!.id).toBe('a');
  });

  it('Forward from Board still steps forward from the chat you left', () => {
    const h = moveChatHistory(visits('a', 'b', 'c'), -1)!.history; // on b
    expect(moveChatHistory(h, 1, undefined, false)!.id).toBe('c');
    expect(canMoveChatHistory(visits('a', 'b'), 1, undefined, false)).toBe(false);
  });

  it('maps ⌘[ / ⌘] and ignores other chords', () => {
    const base = { metaKey: true, ctrlKey: false, altKey: false, shiftKey: false };
    expect(chatHistoryKey({ ...base, key: '[' })).toBe(-1);
    expect(chatHistoryKey({ ...base, key: ']' })).toBe(1);
    expect(chatHistoryKey({ ...base, key: '[', shiftKey: true })).toBeNull();
    expect(chatHistoryKey({ ...base, key: '[', metaKey: false })).toBeNull();
    expect(chatHistoryKey({ ...base, key: 'k' })).toBeNull();
  });
});
