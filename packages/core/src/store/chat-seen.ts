import { existsSync, readFileSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { chatAttention, latestAgentReplyAt, type AttentionThread, type ChatAttention } from '../board/attention.js';
import type { Thread } from '../types/thread.js';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';

/**
 * When the person last had each chat open, on the desktop or the phone.
 * `chatAttention` compares it with the newest agent reply to decide
 * "ready for review" (an unseen finished turn). One small file, not a field
 * on the thread record: marking a chat seen must not race a turn that is
 * rewriting that record, and must not bump `updatedAt` (activity sort).
 */
type SeenMap = Record<string, string>;

let cache: { path: string; mtimeMs: number; map: SeenMap } | null = null;

function seenPath(): string {
  return join(appDataDir(), 'chat-seen.json');
}

function mtime(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

function parse(raw: string): SeenMap {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: SeenMap = {};
    for (const [id, at] of Object.entries(parsed as Record<string, unknown>)) {
      if (id && typeof at === 'string' && at.trim()) out[id] = at.trim();
    }
    return out;
  } catch {
    return {};
  }
}

/** True once the seen file exists. Before that, {@link baselineChatSeen} must run. */
export function chatSeenInitialized(): boolean {
  return existsSync(seenPath());
}

export function readChatSeenMap(): SeenMap {
  const path = seenPath();
  const at = mtime(path);
  if (at == null) return {};
  if (cache && cache.path === path && cache.mtimeMs === at) return cache.map;
  const map = parse(readFileSync(path, 'utf8'));
  cache = { path, mtimeMs: at, map };
  return map;
}

function write(map: SeenMap): void {
  const path = seenPath();
  const tmp = `${path}.${process.pid}.tmp`;
  writePrivateFile(tmp, JSON.stringify(map));
  renameSync(tmp, path);
  cache = { path, mtimeMs: mtime(path) ?? Date.now(), map };
}

/**
 * When the person last saw this chat. A chat with no entry was created after
 * the baseline and never opened, so its creation time counts: its first
 * reply is unseen.
 */
export function chatSeenAt(thread: Pick<Thread, 'id' | 'createdAt'>, map: SeenMap = readChatSeenMap()): string {
  return map[thread.id] ?? thread.createdAt;
}

/** A chat's attention state with its stored seen mark (the phone list reads this). */
export function chatAttentionSeen(
  thread: AttentionThread & Pick<Thread, 'createdAt'>,
  opts: { reviewRequested?: boolean; prOwner?: boolean } = {},
): ChatAttention {
  return chatAttention(thread, { seenAt: chatSeenAt(thread), reviewRequested: opts.reviewRequested, prOwner: opts.prOwner });
}

/** Record that the person has seen this chat up to `at`. Never moves a mark backward unless `force`. */
export function markChatSeen(id: string, at: string, opts?: { force?: boolean }): boolean {
  const key = id.trim();
  const value = at.trim();
  if (!key || !value) return false;
  const map = { ...readChatSeenMap() };
  const prior = map[key];
  if (prior === value) return false;
  if (prior && prior > value && !opts?.force) return false;
  map[key] = value;
  write(map);
  return true;
}

/** Mark the chat unseen again: park its mark just before the newest reply. */
export function markChatUnseen(thread: Pick<Thread, 'id' | 'messages'>): boolean {
  const reply = latestAgentReplyAt(thread);
  if (!reply) return false;
  return markChatSeen(thread.id, new Date(Date.parse(reply) - 1).toISOString(), { force: true });
}

/**
 * First run: every chat that exists counts as seen up to its newest reply,
 * so history does not all light up as ready for review. `imported` carries
 * marks the desktop kept before this file existed (they win: a chat that was
 * unread stays unread).
 */
export function baselineChatSeen(
  threads: Array<Pick<Thread, 'id' | 'createdAt' | 'messages'>>,
  imported: SeenMap = {},
): boolean {
  if (chatSeenInitialized()) return false;
  const map: SeenMap = {};
  for (const thread of threads) {
    map[thread.id] = imported[thread.id] ?? latestAgentReplyAt(thread) ?? thread.createdAt;
  }
  write(map);
  return true;
}

/** Drop marks for chats that no longer exist. */
export function pruneChatSeen(liveIds: Iterable<string>): void {
  const keep = new Set(liveIds);
  const map = readChatSeenMap();
  const next: SeenMap = {};
  let dropped = false;
  for (const [id, at] of Object.entries(map)) {
    if (keep.has(id)) next[id] = at;
    else dropped = true;
  }
  if (dropped) write(next);
}

/**
 * One-time import of the desktop's older per-chat marks (renderer
 * localStorage). An older mark wins, so a chat that was unread stays unread.
 */
export function importChatSeen(imported: SeenMap): number {
  const map = { ...readChatSeenMap() };
  let changed = 0;
  for (const [id, at] of Object.entries(imported)) {
    if (!id || typeof at !== 'string' || !at.trim()) continue;
    const prior = map[id];
    if (prior && prior <= at) continue;
    map[id] = at.trim();
    changed += 1;
  }
  if (changed) write(map);
  return changed;
}
