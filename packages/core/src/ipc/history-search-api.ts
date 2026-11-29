import type { ChatSearchView } from '../store/search-chats.js';

/**
 * Settings → History full-text over archived transcripts. Slim hits with a
 * short snippet (no message dump). Empty query → empty hits; the UI keeps the
 * metadata archived list from getThreads.
 */
export interface HistorySearchIpc {
  searchHistoryChats(query: string, limit?: number): Promise<ChatSearchView>;
}
