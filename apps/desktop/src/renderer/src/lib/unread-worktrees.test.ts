import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Thread } from '@sideboard-ai/core';
import {
  chatSeenAt,
  isChatUnread,
  isGroupUnread,
  latestAgentResponseAt,
  loadChatSeen,
  markChatSeen,
  markChatUnread,
  unreadWorktreeKey,
} from './unread-worktrees';

const T0 = '2026-08-01T00:00:00.000Z';
const T1 = '2026-08-01T10:00:00.000Z';
const T2 = '2026-08-01T10:05:00.000Z';

function thread(id: string, messages: Thread['messages'] = [], over: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    sourceType: 'branch',
    sourceRef: 'main',
    branchName: 'feature',
    worktreePath: '/wt',
    repoPath: '/repo',
    agent: 'claude',
    status: 'idle',
    queue: [],
    parentThreadId: null,
    prUrl: null,
    prTitle: null,
    prState: null,
    createdAt: T0,
    updatedAt: T0,
    messages,
    attachments: [],
    ...over,
  } as Thread;
}

const reply = (ts: string) => ({ role: 'agent' as const, text: 'yo', ts });

let shared: Record<string, string>;
let local: Map<string, string>;
const api = {
  getChatSeen: vi.fn(async () => ({ ...shared })),
  importChatSeen: vi.fn(async (map: Record<string, string>) => {
    for (const [id, at] of Object.entries(map)) if (!shared[id] || shared[id]! > at) shared[id] = at;
    return Object.keys(map).length;
  }),
  markChatSeen: vi.fn(async (id: string, at: string) => {
    shared[id] = at;
    return true;
  }),
  markChatUnseen: vi.fn(async () => true),
};

beforeEach(() => {
  shared = {};
  local = new Map();
  vi.clearAllMocks();
  vi.stubGlobal('localStorage', {
    getItem: (k: string) => local.get(k) ?? null,
    setItem: (k: string, v: string) => void local.set(k, v),
    removeItem: (k: string) => void local.delete(k),
  });
  vi.stubGlobal('window', { sideboard: api });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('shared seen marks on the desktop', () => {
  it('normalizes worktree keys', () => {
    expect(unreadWorktreeKey(thread('1', [], { worktreePath: '/tmp/wt/' }))).toBe('/tmp/wt');
  });

  it('finds the latest agent response timestamp', () => {
    expect(latestAgentResponseAt([thread('a', [reply(T1)]), thread('b', [reply(T2)])])).toBe(T2);
  });

  it('a reply at the mark is seen (the Mac baselines history to its newest reply)', async () => {
    const t = thread('a', [reply(T2)]);
    shared = { a: T2 };
    await loadChatSeen();
    expect(isChatUnread(t, { active: false })).toBe(false);
  });

  it('a reply newer than the mark is unread until seen; the open chat never is', async () => {
    shared = { a: T1 };
    await loadChatSeen();
    const t = thread('a', [reply(T2)]);
    expect(isChatUnread(t, { active: false })).toBe(true);
    expect(isChatUnread(t, { active: true })).toBe(false);
    expect(isGroupUnread([t], { activeChatId: null })).toBe(true);
    expect(markChatSeen(t)).toBe(true);
    expect(api.markChatSeen).toHaveBeenCalledWith('a', T2);
    expect(isChatUnread(t, { active: false })).toBe(false);
  });

  it('can mark a chat unread again, and tells the Mac store', async () => {
    shared = { a: T2 };
    await loadChatSeen();
    const t = thread('a', [reply(T2)]);
    expect(markChatUnread(t)).toBe(true);
    expect(api.markChatUnseen).toHaveBeenCalledWith('a');
    expect(isChatUnread(t, { active: false })).toBe(true);
  });

  it('a chat with no mark counts from its creation, so its first reply is unread', async () => {
    shared = {};
    await loadChatSeen();
    expect(chatSeenAt(thread('new'))).toBe(T0);
    expect(isChatUnread(thread('new', [reply(T1)]), { active: false })).toBe(true);
  });

  it('imports the old localStorage chat marks once, then drops them', async () => {
    local.set('sideboard.lastSeenByWorktree', JSON.stringify({ 'chat:a': T1, '/wt': T2 }));
    shared = { a: T2 };
    await loadChatSeen();
    expect(api.importChatSeen).toHaveBeenCalledWith({ a: T1 });
    expect(local.has('sideboard.lastSeenByWorktree')).toBe(false);
    expect(isChatUnread(thread('a', [reply(T2)]), { active: false })).toBe(true);
  });
});
