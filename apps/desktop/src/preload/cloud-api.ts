import { ipcRenderer, type IpcRendererEvent } from 'electron';
import type { IpcApi } from '@sideboard-ai/core';

/** The cloud host's client role (docs/system/self-hosted-cloud.md; main: `cloud-client.ts`), S1 to S3b. */

function listen<T>(channel: string, listener: (value: T) => void): () => void {
  const handler = (_e: IpcRendererEvent, value: T) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => void ipcRenderer.removeListener(channel, handler);
}

type CloudKeys = 'openCloudChat' | 'settleCloudSend' | 'listRemoteCloudHosts' | 'readCloudShown' | 'getCloudStatus' | 'onCloudChanged' | 'listCloudCandidates' | 'approveCloudHost' | 'confirmCloudOnly' | 'answerCloudMcpAsk' | 'getCloudMcpPolicy' | 'setCloudMcpPolicy' | 'shareCloudMcp' | 'skipCloudMcpSignIn' | 'ackCloudMcpNotice' | 'setCloudConnectionMacOnly' | 'shareCloudConnection' | 'ackCloudConnectionsNotice' | 'listCloudRows' | 'answerCloudAsk' | 'decideCloudQueued' | 'previewCloudNote' | 'decideCloudNote' | 'runCloudSetup' | 'lockMyCloud' | 'listCloudClients' | 'removeCloudClient' | 'listCloudSecrets' | 'revokeCloudSecret' | 'getCloudRevokeNote' | 'getCloudStack' | 'getCloudAssistants' | 'setCloudAssistants' | 'revokeCloudAssistant' | 'getCloudGithubApp' | 'createCloudGithubApp' | 'removeCloudGithubApp' | 'getCloudMirror' | 'setCloudMirror' | 'getCloudSignIns' | 'addCloudClaudeSignIn' | 'addCloudCodexSignIn' | 'cancelCloudCodexSignIn' | 'addCloudCodexDeviceCode' | 'revokeCloudSignIn' | 'keepWorkingHere' | 'moveHereNow' | 'releaseReturned' | 'dismissReturned';

export const cloudApi: Pick<IpcApi, CloudKeys> = {
  listRemoteCloudHosts: () => ipcRenderer.invoke('listRemoteCloudHosts'),
  openCloudChat: (threadId) => ipcRenderer.invoke('openCloudChat', threadId),
  settleCloudSend: (threadId, opId, what) => ipcRenderer.invoke('settleCloudSend', threadId, opId, what),
  getCloudStatus: () => ipcRenderer.invoke('getCloudStatus'),
  onCloudChanged: (listener) => listen('cloud:changed', listener),
  listCloudCandidates: () => ipcRenderer.invoke('listCloudCandidates'),
  approveCloudHost: (ids, cloudOnly) => ipcRenderer.invoke('approveCloudHost', ids, cloudOnly),
  confirmCloudOnly: (ids) => ipcRenderer.invoke('confirmCloudOnly', ids),
  answerCloudMcpAsk: (askId, decision) => ipcRenderer.invoke('answerCloudMcpAsk', askId, decision),
  getCloudSignIns: () => ipcRenderer.invoke('getCloudSignIns'),
  addCloudClaudeSignIn: (token) => ipcRenderer.invoke('addCloudClaudeSignIn', token),
  addCloudCodexSignIn: () => ipcRenderer.invoke('addCloudCodexSignIn'),
  cancelCloudCodexSignIn: () => ipcRenderer.invoke('cancelCloudCodexSignIn'),
  addCloudCodexDeviceCode: () => ipcRenderer.invoke('addCloudCodexDeviceCode'),
  revokeCloudSignIn: (service, version) => ipcRenderer.invoke('revokeCloudSignIn', service, version),
  getCloudGithubApp: () => ipcRenderer.invoke('getCloudGithubApp'),
  createCloudGithubApp: (owner) => ipcRenderer.invoke('createCloudGithubApp', owner),
  removeCloudGithubApp: (owner) => ipcRenderer.invoke('removeCloudGithubApp', owner),
  getCloudMcpPolicy: () => ipcRenderer.invoke('getCloudMcpPolicy'),
  shareCloudMcp: (serverId) => ipcRenderer.invoke('shareCloudMcp', serverId),
  skipCloudMcpSignIn: (serverId) => ipcRenderer.invoke('skipCloudMcpSignIn', serverId),
  ackCloudMcpNotice: () => ipcRenderer.invoke('ackCloudMcpNotice'),
  setCloudConnectionMacOnly: (service, macOnly) => ipcRenderer.invoke('setCloudConnectionMacOnly', service, macOnly),
  shareCloudConnection: (service) => ipcRenderer.invoke('shareCloudConnection', service),
  ackCloudConnectionsNotice: () => ipcRenderer.invoke('ackCloudConnectionsNotice'),
  setCloudMcpPolicy: (change, confirmed) => ipcRenderer.invoke('setCloudMcpPolicy', change, confirmed),
  listCloudRows: () => ipcRenderer.invoke('listCloudRows'),
  answerCloudAsk: (workspaceId, chatId, askId, answer) => ipcRenderer.invoke('answerCloudAsk', workspaceId, chatId, askId, answer),
  readCloudShown: (workspaceId, chatId, want) => ipcRenderer.invoke('readCloudShown', workspaceId, chatId, want),
  decideCloudQueued: (id, send) => ipcRenderer.invoke('decideCloudQueued', id, send),
  previewCloudNote: (workspaceId, noteId) => ipcRenderer.invoke('previewCloudNote', workspaceId, noteId),
  decideCloudNote: (workspaceId, noteId, action, seen) => ipcRenderer.invoke('decideCloudNote', workspaceId, noteId, action, seen),
  runCloudSetup: (workspaceId) => ipcRenderer.invoke('runCloudSetup', workspaceId),
  lockMyCloud: () => ipcRenderer.invoke('lockMyCloud'),
  listCloudClients: () => ipcRenderer.invoke('listCloudClients'),
  removeCloudClient: (publicKey) => ipcRenderer.invoke('removeCloudClient', publicKey),
  listCloudSecrets: () => ipcRenderer.invoke('listCloudSecrets'),
  revokeCloudSecret: (id, version) => ipcRenderer.invoke('revokeCloudSecret', id, version),
  getCloudRevokeNote: (id, version) => ipcRenderer.invoke('getCloudRevokeNote', id, version),
  getCloudStack: () => ipcRenderer.invoke('getCloudStack'),
  keepWorkingHere: (worktreePath) => ipcRenderer.invoke('keepWorkingHere', worktreePath),
  moveHereNow: (worktreePath) => ipcRenderer.invoke('moveHereNow', worktreePath),
  releaseReturned: (worktreePath) => ipcRenderer.invoke('releaseReturned', worktreePath),
  dismissReturned: (worktreePath) => ipcRenderer.invoke('dismissReturned', worktreePath),
  getCloudMirror: () => ipcRenderer.invoke('getCloudMirror'),
  setCloudMirror: (change) => ipcRenderer.invoke('setCloudMirror', change),
  getCloudAssistants: () => ipcRenderer.invoke('getCloudAssistants'),
  setCloudAssistants: (change) => ipcRenderer.invoke('setCloudAssistants', change),
  revokeCloudAssistant: (grantId) => ipcRenderer.invoke('revokeCloudAssistant', grantId),
};
