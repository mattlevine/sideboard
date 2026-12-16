/**
 * When the person last saw each chat, shared with the phone and the main
 * process (core `store/chat-seen.ts`, over IPC). A chat whose latest finished
 * turn is newer than its mark is "ready for review" (`chatAttention`); the
 * sidebar draws that as the solid dot. Opening a chat marks it seen.
 *
 * The renderer keeps a copy of the marks so rows render synchronously, and
 * updates it optimistically when it marks a chat.
 */

import { useSyncExternalStore } from 'react';
import type { Thread } from '@sideboard-ai/core';
import { hasUnseenTurn, latestAgentReplyAt } from '@sideboard/home-board';

/** The pre-shared localStorage map (`chat:<id>` and worktree keys). Imported once, then removed. */
const LEGACY_STORAGE_KEY = 'sideboard.lastSeenByWorktree';

let marks: Record<string, string> = {};
let loaded = false;
const listeners = new Set<() => void>();

let epoch = 0;

function emit(): void {
  epoch += 1;
  for (const fn of listeners) fn();
}

/** Changes whenever the marks change; a memo that reads them depends on it. */
export function useChatSeenEpoch(): number {
  return useSyncExternalStore(subscribeChatSeen, () => epoch);
}

/** Re-render when marks change (load, mark, phone opened a chat). */
export function subscribeChatSeen(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function legacyChatMarks(): Record<string, string> | null {
  try {
    const raw = localStorage.getItem(LEGACY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    const out: Record<string, string> = {};
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (key.startsWith('chat:') && typeof value === 'string' && value.trim()) out[key.slice(5)] = value.trim();
      }
    }
    return out;
  } catch {
    return null;
  }
}

/** Load the shared marks (and import the old localStorage ones once). Safe to call again to refresh. */
export async function loadChatSeen(): Promise<void> {
  const api = window.sideboard;
  if (!api?.getChatSeen) return;
  const legacy = legacyChatMarks();
  if (legacy) {
    try {
      await api.importChatSeen(legacy);
      localStorage.removeItem(LEGACY_STORAGE_KEY);
    } catch {
      // Keep the old map for the next launch.
    }
  }
  try {
    marks = { ...(await api.getChatSeen()) };
    loaded = true;
    emit();
  } catch {
    // Without marks no turn counts as unseen.
  }
}

let reviewRequested = new Set<string>();

/**
 * Chats whose pull request waits on your review, from the shared review
 * snapshot (`reviewRequestedChatIds`). They read as ready for review.
 */
export function setReviewRequestedChatIds(ids: Set<string>): void {
  const same = ids.size === reviewRequested.size && [...ids].every((id) => reviewRequested.has(id));
  if (same) return;
  reviewRequested = new Set(ids);
  emit();
}

export function isReviewRequestedChat(id: string): boolean {
  return reviewRequested.has(id);
}

export function unreadWorktreeKey(thread: Pick<Thread, 'worktreePath' | 'repoPath'>): string {
  const key = thread.worktreePath?.trim() || thread.repoPath || '';
  return key.replace(/\/+$/, '') || key;
}

/** Newest agent reply in a group. */
export function latestAgentResponseAt(threads: Thread[]): string | null {
  let max = '';
  for (const t of threads) {
    const at = latestAgentReplyAt(t);
    if (at && at > max) max = at;
  }
  return max || null;
}

/** The chat's seen mark. Before the marks load, null: nothing counts as unseen yet. */
export function chatSeenAt(thread: Pick<Thread, 'id' | 'createdAt'>): string | null {
  if (!loaded) return null;
  return marks[thread.id] ?? thread.createdAt;
}

export function markChatSeen(thread: Thread, at?: string): boolean {
  const value = at ?? latestAgentReplyAt(thread) ?? new Date().toISOString();
  const prior = marks[thread.id];
  if (prior && prior >= value) return false;
  marks = { ...marks, [thread.id]: value };
  void window.sideboard?.markChatSeen?.(thread.id, value);
  emit();
  return true;
}

/** Mark unread by parking the mark just before the latest agent reply. */
export function markChatUnread(thread: Thread): boolean {
  const reply = latestAgentReplyAt(thread);
  if (!reply) return false;
  marks = { ...marks, [thread.id]: new Date(Date.parse(reply) - 1).toISOString() };
  void window.sideboard?.markChatUnseen?.(thread.id);
  emit();
  return true;
}

/** The latest finished turn is unseen, and the chat is not the one on screen. */
export function isChatUnread(thread: Thread, opts: { active: boolean }): boolean {
  if (opts.active) return false;
  return hasUnseenTurn(thread, chatSeenAt(thread));
}

export function isGroupUnread(group: Thread[], opts: { activeChatId: string | null }): boolean {
  return group.some((t) => isChatUnread(t, { active: t.id === opts.activeChatId }));
}
