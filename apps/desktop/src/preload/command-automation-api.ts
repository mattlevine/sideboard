import { ipcRenderer } from 'electron';
import type { CommandAutomationApi } from '@sideboard-ai/core';
import { cloudAutomationApi } from './cloud-automation-api';

export const commandAutomationApi: CommandAutomationApi = {
  ...cloudAutomationApi,
  listCommandAutomations: () => ipcRenderer.invoke('listCommandAutomations'),
  listCommandProposals: () => ipcRenderer.invoke('listCommandProposals'),
  saveCommandAutomation: (draft, id, proposalId) => ipcRenderer.invoke('saveCommandAutomation', draft, id, proposalId),
  setCommandAutomationEnabled: (id, enabled, proposalId) =>
    ipcRenderer.invoke('setCommandAutomationEnabled', id, enabled, proposalId),
  deleteCommandAutomation: (id, proposalId) => ipcRenderer.invoke('deleteCommandAutomation', id, proposalId),
  listRestorableAutomations: () => ipcRenderer.invoke('listRestorableAutomations'),
  restoreAutomation: (id) => ipcRenderer.invoke('restoreAutomation', id),
  runCommandAutomation: (id) => ipcRenderer.invoke('runCommandAutomation', id),
  dismissCommandProposal: (id) => ipcRenderer.invoke('dismissCommandProposal', id),
  listCommandReports: (id) => ipcRenderer.invoke('listCommandReports', id),
  dismissCommandReports: (id) => ipcRenderer.invoke('dismissCommandReports', id),
};
