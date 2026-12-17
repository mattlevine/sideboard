import { ipcRenderer } from 'electron';
import type { IpcApi } from '@sideboard-ai/core';

/** Seen marks, notification clicks, and the side column ledger (docs/system/attention.md; main: `attention-main.ts`). */
export const attentionApi: Pick<
  IpcApi,
  | 'getChatSeen'
  | 'markChatSeen'
  | 'markChatUnseen'
  | 'importChatSeen'
  | 'onOpenAttention'
  | 'takeOpenAttention'
  | 'getRightPaneLedgers'
  | 'setRightPaneLedger'
> = {
  getChatSeen: () => ipcRenderer.invoke('getChatSeen'),
  markChatSeen: (id, at) => ipcRenderer.invoke('markChatSeen', id, at),
  markChatUnseen: (id) => ipcRenderer.invoke('markChatUnseen', id),
  importChatSeen: (map) => ipcRenderer.invoke('importChatSeen', map),
  onOpenAttention: (listener) => {
    const handler = () => listener();
    ipcRenderer.on('app:open-attention', handler);
    return () => void ipcRenderer.removeListener('app:open-attention', handler);
  },
  takeOpenAttention: () => ipcRenderer.invoke('attention:take-open'),
  getRightPaneLedgers: () => ipcRenderer.invoke('getRightPaneLedgers'),
  setRightPaneLedger: (id, ledger) => ipcRenderer.invoke('setRightPaneLedger', id, ledger),
};
