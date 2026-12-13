import { ipcMain } from 'electron';
import {
  listMcpServers,
  removeMcpServer,
  saveMcpServer,
  setMcpServerEnabled,
  testMcpServer,
  type McpServerInput,
} from '@sideboard-ai/core';

/** Settings → Connectors → MCP servers. Replies never carry env / header values. */
export function registerMcpServersIpc(): void {
  ipcMain.handle('listMcpServers', () => listMcpServers());
  ipcMain.handle('saveMcpServer', (_e, input: McpServerInput) => saveMcpServer(input));
  ipcMain.handle('setMcpServerEnabled', (_e, id: string, enabled: boolean) =>
    setMcpServerEnabled(id, enabled === true),
  );
  ipcMain.handle('removeMcpServer', (_e, id: string) => removeMcpServer(id));
  ipcMain.handle('testMcpServer', (_e, id: string) => testMcpServer(id));
}
