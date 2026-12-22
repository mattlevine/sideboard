import { ipcRenderer, type IpcRendererEvent } from 'electron';
import type { IpcApi } from '@sideboard-ai/core';

function listen<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => void ipcRenderer.removeListener(channel, handler);
}

/** Settings → Remote → Assistants and the Needs you consent card (main: `connector-host.ts`). */
export const connectorApi: Pick<
  IpcApi,
  'getConnectorStatus' | 'approveConnector' | 'denyConnector' | 'revokeConnector' | 'onConnectorChanged'
> = {
  getConnectorStatus: () => ipcRenderer.invoke('getConnectorStatus'),
  approveConnector: (code) => ipcRenderer.invoke('approveConnector', code),
  denyConnector: (code) => ipcRenderer.invoke('denyConnector', code),
  revokeConnector: (grantId) => ipcRenderer.invoke('revokeConnector', grantId),
  onConnectorChanged: (listener) => listen('connector:changed', listener),
};

/** A settings card the person answered changed settings (main: `lead-settings.ts`); open windows reload. */
export const leadSettingsApi: Pick<IpcApi, 'onAppSettingsChanged'> = {
  onAppSettingsChanged: (listener) => listen('settings:changed', listener),
};

/** Agent CLI versions and the outdated notice (main: `cli-update-ipc.ts`). */
export const agentCliApi: Pick<IpcApi, 'getAgentCliVersions' | 'updateAgentClis' | 'onAgentCliVersions'> = {
  getAgentCliVersions: (opts) => ipcRenderer.invoke('getAgentCliVersions', opts),
  updateAgentClis: (ids) => ipcRenderer.invoke('updateAgentClis', ids),
  onAgentCliVersions: (listener) => listen('agentCli:versions', listener),
};
