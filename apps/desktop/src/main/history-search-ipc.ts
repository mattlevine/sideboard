import { ipcMain } from 'electron';
import {
  SEARCH_CHATS_MAX_LIMIT,
  searchArchivedChats,
  type Orchestrator,
} from '@sideboard-ai/core';

/**
 * Settings → History full-text over archived transcripts only. getThreads
 * stays slim; hits carry a short snippet, not message bodies.
 */
export function registerHistorySearchIpc(orch: Orchestrator): void {
  ipcMain.handle('searchHistoryChats', (_e, query: string, limit?: number) =>
    searchArchivedChats(orch.getThreads(true), {
      query: typeof query === 'string' ? query : '',
      limit: limit ?? SEARCH_CHATS_MAX_LIMIT,
    }),
  );
}
