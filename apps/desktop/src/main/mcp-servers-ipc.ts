import { BrowserWindow, ipcMain, shell } from 'electron';
import {
  connectMcpServer,
  disconnectMcpServer,
  listMcpServers,
  McpOAuthCancelledError,
  onMcpServersChanged,
  removeMcpServer,
  saveMcpServer,
  setMcpServerEnabled,
  startMcpOAuthRefresher,
  testMcpServer,
  type McpServerInput,
} from '@sideboard-ai/core';
import { setCloudMcpMacOnly, shareConnectedMcpServer, shareEnabledMcpServer } from './cloud-client';

/**
 * Settings → Connectors → MCP servers. Replies never carry env / header values
 * or tokens. Every list write in this process (a token refresh, a refresh
 * failure from the agent proxy) is pushed as `mcpServers:changed`, which also
 * feeds the Needs you Reconnect row.
 */
export function registerMcpServersIpc(): void {
  ipcMain.handle('listMcpServers', () => listMcpServers());
  ipcMain.handle('saveMcpServer', (_e, input: McpServerInput) => saveMcpServer(input));
  ipcMain.handle('setMcpServerEnabled', (_e, id: string, enabled: boolean) => {
    const servers = setMcpServerEnabled(id, enabled === true);
    if (enabled === true) shareEnabledMcpServer(id);
    return servers;
  });
  ipcMain.handle('setMcpServerMacOnly', (_e, id: string, macOnly: boolean) => {
    setCloudMcpMacOnly(id, macOnly === true);
    return listMcpServers();
  });
  ipcMain.handle('removeMcpServer', (_e, id: string) => removeMcpServer(id));
  ipcMain.handle('testMcpServer', (_e, id: string) => testMcpServer(id));

  const signIns = new Map<string, AbortController>();
  ipcMain.handle('connectMcpServer', async (_e, id: string) => {
    signIns.get(id)?.abort();
    const ac = new AbortController();
    signIns.set(id, ac);
    try {
      const servers = await connectMcpServer(id, { openUrl: (url) => shell.openExternal(url), signal: ac.signal });
      shareConnectedMcpServer(id);
      return servers;
    } catch (err) {
      if (err instanceof McpOAuthCancelledError) throw new Error('Sign-in cancelled');
      throw err;
    } finally {
      if (signIns.get(id) === ac) signIns.delete(id);
    }
  });
  ipcMain.handle('cancelMcpServerConnect', (_e, id: string) => {
    signIns.get(id)?.abort();
  });
  ipcMain.handle('disconnectMcpServer', (_e, id: string) => disconnectMcpServer(id));

  onMcpServersChanged((servers) => {
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('mcpServers:changed', servers);
  });
  startMcpOAuthRefresher();
}
