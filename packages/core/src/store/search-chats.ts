import type { Thread, ThreadMessage } from '../types/thread.js';
import { listThreads } from './thread-store.js';

/** Same page size idea as list_archive, smaller because each hit carries a snippet. */
export const SEARCH_CHATS_DEFAULT_LIMIT = 20;
/** Default / MCP tool page size. */
export const SEARCH_CHATS_MAX_LIMIT = 50;
/** Absolute ceiling (phone History paginates over the full hit set). */
export const SEARCH_CHATS_HARD_MAX = 5_000;

export type ChatSearchHit = {
  id: string;
  title: string;
  status: Thread['status'];
  updatedAt: string;
  snippet: string;
  link: string;
};

export type ChatSearchView = {
  query: string;
  hits: ChatSearchHit[];
  shown: number;
  hidden: number;
  total: number;
};

const SNIPPET_BEFORE = 48;
const SNIPPET_AFTER = 96;
const SNIPPET_MAX = 240;

function clampLimit(limit?: number): number {
  if (limit == null || !Number.isFinite(limit)) return SEARCH_CHATS_DEFAULT_LIMIT;
  return Math.min(SEARCH_CHATS_HARD_MAX, Math.max(1, Math.floor(limit)));
}

function normalized(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function pushText(out: string[], value: string | undefined): void {
  const text = value?.trim();
  if (text) out.push(text);
}

/** Passages a person could have read in the transcript, in turn order. */
function passages(message: ThreadMessage): string[] {
  const out: string[] = [];
  pushText(out, message.text);
  for (const part of message.parts ?? []) {
    if (part.type === 'text' || part.type === 'thinking') {
      pushText(out, part.text);
      continue;
    }
    pushText(out, part.result);
    pushText(out, part.detail);
    pushText(out, part.description);
    // Omit tool names — Read/Write/Grep/Shell would match almost every chat.
  }
  return out;
}

function snippetAround(source: string, needle: string): string {
  const flat = normalized(source);
  const idx = flat.toLowerCase().indexOf(needle);
  if (idx < 0) return flat.slice(0, SNIPPET_MAX);
  const start = Math.max(0, idx - SNIPPET_BEFORE);
  let end = Math.min(flat.length, idx + needle.length + SNIPPET_AFTER);
  if (end - start > SNIPPET_MAX) end = start + SNIPPET_MAX;
  const prefix = start > 0 ? '…' : '';
  const suffix = end < flat.length ? '…' : '';
  return `${prefix}${flat.slice(start, end)}${suffix}`;
}

/**
 * First transcript passage that contains `needle` (already normalized and
 * lowercased). Title is a fallback so a chat name still resolves. Branch,
 * repo, and ticket metadata are list_archive, not this search.
 */
function matchingPassage(thread: Thread, needle: string): string | null {
  const messages = [...(thread.compactedMessages ?? []), ...(thread.messages ?? [])];
  for (const message of messages) {
    for (const passage of passages(message)) {
      if (normalized(passage).toLowerCase().includes(needle)) return passage;
    }
  }
  const title = thread.title ?? '';
  if (normalized(title).toLowerCase().includes(needle)) return title;
  return null;
}

/**
 * Full-text search over stored transcripts. `threads` is the thread-store
 * list (live and archived), the same records list_archive reads before it
 * drops message text. A hit requires the phrase in message text, compacted
 * history, tool output, or the title.
 */
export function searchChats(
  threads: Thread[],
  opts: { query: string; limit?: number },
): ChatSearchView {
  const query = normalized(opts.query ?? '');
  const needle = query.toLowerCase();
  if (!needle) {
    return { query, hits: [], shown: 0, hidden: 0, total: 0 };
  }
  const hits: ChatSearchHit[] = [];
  for (const thread of threads) {
    const passage = matchingPassage(thread, needle);
    if (!passage) continue;
    hits.push({
      id: thread.id,
      title: thread.title?.trim() || 'Untitled',
      status: thread.status,
      updatedAt: thread.updatedAt,
      snippet: snippetAround(passage, needle),
      link: `sideboard://chat/${thread.id}`,
    });
  }
  hits.sort((a, b) => {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
    return a.id.localeCompare(b.id);
  });
  const limit = clampLimit(opts.limit);
  const page = hits.slice(0, limit);
  return {
    query,
    hits: page,
    shown: page.length,
    hidden: Math.max(0, hits.length - page.length),
    total: hits.length,
  };
}

/** Search every stored chat, including archived, via the thread store. */
export function searchStoredChats(opts: { query: string; limit?: number }): ChatSearchView {
  return searchChats(listThreads({ includeArchived: true }), opts);
}

/**
 * Settings → History full-text: only archived chats. Live chats stay on
 * search_chats / Find-in-chat. Empty query returns no hits (caller keeps the
 * metadata archived list).
 */
export function searchArchivedChats(
  threads: Thread[],
  opts: { query: string; limit?: number },
): ChatSearchView {
  return searchChats(
    threads.filter((thread) => thread.status === 'archived'),
    opts,
  );
}

/** Archived-only search over every stored chat record. */
export function searchStoredArchivedChats(opts: {
  query: string;
  limit?: number;
}): ChatSearchView {
  return searchArchivedChats(listThreads({ includeArchived: true }), opts);
}
