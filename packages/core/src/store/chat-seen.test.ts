import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  baselineChatSeen,
  chatSeenAt,
  chatSeenInitialized,
  importChatSeen,
  markChatSeen,
  markChatUnseen,
  pruneChatSeen,
  readChatSeenMap,
} from './chat-seen.js';

const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-01T00:01:00.000Z';
const T2 = '2026-12-01T00:02:00.000Z';

let dir = '';
const prior = process.env.SIDEBOARD_APP_DATA;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-seen-'));
  process.env.SIDEBOARD_APP_DATA = dir;
});

afterEach(() => {
  if (prior === undefined) delete process.env.SIDEBOARD_APP_DATA;
  else process.env.SIDEBOARD_APP_DATA = prior;
  rmSync(dir, { recursive: true, force: true });
});

const chat = (id: string, replyAt?: string) => ({
  id,
  createdAt: T0,
  messages: replyAt ? [{ role: 'agent' as const, text: 'ok', ts: replyAt }] : [],
});

describe('chat seen marks', () => {
  it('baselines existing chats as seen up to their newest reply, once', () => {
    expect(chatSeenInitialized()).toBe(false);
    expect(baselineChatSeen([chat('a', T2), chat('b')])).toBe(true);
    expect(readChatSeenMap()).toEqual({ a: T2, b: T0 });
    expect(baselineChatSeen([chat('a', T0)])).toBe(false);
  });

  it('keeps an imported (older) desktop mark so an unread chat stays unread', () => {
    baselineChatSeen([chat('a', T2)], { a: T1 });
    expect(readChatSeenMap().a).toBe(T1);
    expect(importChatSeen({ a: T0, b: T1 })).toBe(2);
    expect(readChatSeenMap()).toEqual({ a: T0, b: T1 });
    expect(importChatSeen({ a: T2 })).toBe(0);
  });

  it('a chat created after the baseline counts from its creation, so its first reply is unseen', () => {
    baselineChatSeen([]);
    expect(chatSeenAt({ id: 'new', createdAt: T0 })).toBe(T0);
  });

  it('only moves a mark forward unless forced, and marks unseen just before the reply', () => {
    markChatSeen('a', T2);
    expect(markChatSeen('a', T1)).toBe(false);
    expect(readChatSeenMap().a).toBe(T2);
    expect(markChatUnseen(chat('a', T2))).toBe(true);
    expect(readChatSeenMap().a < T2).toBe(true);
    expect(markChatUnseen(chat('nothing'))).toBe(false);
  });

  it('prunes marks for chats that are gone', () => {
    markChatSeen('a', T1);
    markChatSeen('b', T1);
    pruneChatSeen(['a']);
    expect(readChatSeenMap()).toEqual({ a: T1 });
  });
});
