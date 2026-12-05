import { ipcMain } from 'electron';
import { chatPreviewFields, slimThreadForUiList, type Orchestrator } from '@sideboard-ai/core';

/**
 * Small per-chat reads that are not the open chat: the slim list record and
 * the chat-reference hover card. Both stay off the full transcript over IPC.
 */
export function registerChatPreviewIpc(orch: Orchestrator): void {
  ipcMain.handle('getThreadSlim', (_e, id: string) => {
    const thread = orch.getThread(id);
    return thread ? slimThreadForUiList(thread) : null;
  });
  ipcMain.handle('getChatPreview', (_e, id: string) => {
    const thread = typeof id === 'string' && id.trim() ? orch.getThread(id.trim()) : null;
    return thread ? chatPreviewFields(thread) : null;
  });
}
