import { ipcRenderer } from 'electron';
import type { CloudAutomationApi } from '@sideboard-ai/core';

export const cloudAutomationApi: CloudAutomationApi = {
  getCloudRuns: (id) => ipcRenderer.invoke('getCloudRuns', id),
  listAutomationProjects: () => ipcRenderer.invoke('listAutomationProjects'),
  approveCloudRuns: (id, draft) => ipcRenderer.invoke('approveCloudRuns', id, draft),
  stopCloudRuns: (id) => ipcRenderer.invoke('stopCloudRuns', id),
  listCloudKeyWarnings: () => ipcRenderer.invoke('listCloudKeyWarnings'),
  getCloudResponder: (id) => ipcRenderer.invoke('getCloudResponder', id),
  approveCloudResponder: (id, draft) => ipcRenderer.invoke('approveCloudResponder', id, draft),
  stopCloudResponder: (id) => ipcRenderer.invoke('stopCloudResponder', id),
  getCloudPrompt: (id) => ipcRenderer.invoke('getCloudPrompt', id),
  listCloudPromptLines: () => ipcRenderer.invoke('listCloudPromptLines'),
  reviewCloudPrompt: (id, answers) => ipcRenderer.invoke('reviewCloudPrompt', id, answers),
  approveCloudPrompt: (token) => ipcRenderer.invoke('approveCloudPrompt', token),
  stopCloudPrompt: (id) => ipcRenderer.invoke('stopCloudPrompt', id),
};
