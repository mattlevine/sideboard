import type { Thread } from '../types/thread.js';
import { workspaceNameLabel } from '../git/worktree-labels.js';
import { isGlobalThread } from '../store/global-workspace.js';
import {
  SEARCH_CHATS_MAX_LIMIT,
  searchChats,
} from '../store/search-chats.js';
import { listThreads } from '../store/thread-store.js';
import type { PhoneHistoryChat, PhoneHistoryPage } from './phone-chats.js';
import { clip, listPhoneMessages } from './phone-transcript.js';

const PREVIEW_LIMIT = 90;
const HISTORY_PAGE_SIZE = 40;

function previewOf(thread: Thread): string {
  const messages = listPhoneMessages(thread);
  const last = messages[messages.length - 1];
  if (!last) return '';
  return clip(last.text.replace(/\s+/g, ' ').trim(), PREVIEW_LIMIT);
}

function repoName(repoPath: string): string {
  const parts = repoPath.replace(/\/$/, '').split('/');
  return parts[parts.length - 1] || repoPath;
}

function isProjectPath(path: string): boolean {
  if (!path || path === '/' || path === '.') return false;
  return !isGlobalThread({ repoPath: path });
}

function historyStamp(thread: Thread): string {
  return thread.archivedAt || thread.updatedAt;
}

function historyCursor(chat: { updatedAt: string; id: string }): string {
  return `${chat.updatedAt}\t${chat.id}`;
}

function archivedHistoryThreads(): Thread[] {
  return listThreads({ includeArchived: true })
    .filter((thread) => thread.status === 'archived')
    .filter((thread) => isGlobalThread(thread) || isProjectPath(thread.repoPath));
}

function toHistoryChat(thread: Thread, preview: string): PhoneHistoryChat {
  const workspace = workspaceNameLabel(thread);
  return {
    id: thread.id,
    title: thread.title?.trim() || 'Untitled',
    preview,
    updatedAt: historyStamp(thread),
    where: isGlobalThread(thread) ? 'Orchestration' : repoName(thread.repoPath),
    agent: thread.agent,
    ...(thread.agent === 'acp'
      ? { acpHarness: thread.acpHarness === 'copilot' ? ('copilot' as const) : ('gemini' as const) }
      : {}),
    ...(workspace ? { workspace } : {}),
  };
}

function pageHistory(all: PhoneHistoryChat[], after: string): PhoneHistoryPage {
  let start = 0;
  if (after) {
    const index = all.findIndex((chat) => historyCursor(chat) === after);
    start = index >= 0 ? index + 1 : all.length;
  }
  const chats = all.slice(start, start + HISTORY_PAGE_SIZE);
  const last = chats.at(-1);
  const more = start + chats.length < all.length;
  return {
    chats,
    total: all.length,
    ...(more && last ? { next: historyCursor(last) } : {}),
  };
}

/**
 * Settings → History on phone. Empty query keeps the archived metadata list
 * (last-message preview). Non-empty query runs full-text search over stored
 * transcripts via searchChats; each hit's preview is a short snippet only.
 */
export function listPhoneHistory(opts?: { query?: string; after?: string }): PhoneHistoryPage {
  const query = opts?.query?.trim() ?? '';
  const after = opts?.after?.trim() ?? '';
  const archived = archivedHistoryThreads();

  if (query) {
    const byId = new Map(archived.map((thread) => [thread.id, thread]));
    const view = searchChats(archived, { query, limit: SEARCH_CHATS_MAX_LIMIT });
    const all: PhoneHistoryChat[] = [];
    for (const hit of view.hits) {
      const thread = byId.get(hit.id);
      if (!thread) continue;
      all.push(toHistoryChat(thread, hit.snippet));
    }
    return pageHistory(all, after);
  }

  const all = archived
    .sort((a, b) => (historyStamp(a) < historyStamp(b) ? 1 : historyStamp(a) > historyStamp(b) ? -1 : 0))
    .map((thread) => toHistoryChat(thread, previewOf(thread)));
  return pageHistory(all, after);
}
