import { ipcRenderer, type IpcRendererEvent } from 'electron';
import type { IpcApi } from '@sideboard-ai/core';

/** Seen marks and notification clicks (docs/system/attention.md; main: `attention-main.ts`). */
export const attentionApi: Pick<IpcApi, 'getChatSeen' | 'markChatSeen' | 'markChatUnseen' | 'importChatSeen' | 'onOpenAttention'> = {
  getChatSeen: () => ipcRenderer.invoke('getChatSeen'),
  markChatSeen: (id, at) => ipcRenderer.invoke('markChatSeen', id, at),
  markChatUnseen: (id) => ipcRenderer.invoke('markChatUnseen', id),
  importChatSeen: (map) => ipcRenderer.invoke('importChatSeen', map),
  onOpenAttention: (listener) => {
    const handler = (_event: IpcRendererEvent, payload: { chatId: string | null }) => listener(payload);
    ipcRenderer.on('app:open-attention', handler);
    return () => void ipcRenderer.removeListener('app:open-attention', handler);
  },
};
