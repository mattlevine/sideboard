import { ipcRenderer } from 'electron';
import type { CloudAutomationApi } from '@sideboard-ai/core';

export const cloudAutomationApi: CloudAutomationApi = {
  getCloudRuns: (id) => ipcRenderer.invoke('getCloudRuns', id),
  approveCloudRuns: (id, draft) => ipcRenderer.invoke('approveCloudRuns', id, draft),
  stopCloudRuns: (id) => ipcRenderer.invoke('stopCloudRuns', id),
  listCloudKeyWarnings: () => ipcRenderer.invoke('listCloudKeyWarnings'),
};
