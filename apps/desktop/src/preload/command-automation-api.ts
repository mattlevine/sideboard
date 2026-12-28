import { ipcRenderer } from 'electron';
import type { CommandAutomationApi } from '@sideboard-ai/core';

export const commandAutomationApi: CommandAutomationApi = {
  listCommandAutomations: () => ipcRenderer.invoke('listCommandAutomations'),
  listCommandProposals: () => ipcRenderer.invoke('listCommandProposals'),
  saveCommandAutomation: (draft, id, proposalId) => ipcRenderer.invoke('saveCommandAutomation', draft, id, proposalId),
  setCommandAutomationEnabled: (id, enabled) => ipcRenderer.invoke('setCommandAutomationEnabled', id, enabled),
  deleteCommandAutomation: (id) => ipcRenderer.invoke('deleteCommandAutomation', id),
  runCommandAutomation: (id) => ipcRenderer.invoke('runCommandAutomation', id),
  dismissCommandProposal: (id) => ipcRenderer.invoke('dismissCommandProposal', id),
  listCommandReports: (id) => ipcRenderer.invoke('listCommandReports', id),
  dismissCommandReports: (id) => ipcRenderer.invoke('dismissCommandReports', id),
};
