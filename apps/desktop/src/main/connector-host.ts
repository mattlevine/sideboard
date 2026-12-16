import { ipcMain, Notification, type BrowserWindow } from 'electron';
import { ConnectorHost, writeConnectorStatusSnapshot, type ConnectorHostStatus } from '@sideboard-ai/core';

/**
 * Settings → Remote → Assistants: the desktop owns the HTTP MCP child
 * (core `mcp/http/connector-host.ts`) while it hosts this Mac. The renderer
 * shows its status, the Needs you consent card, and Revoke.
 */
const host = new ConnectorHost({ log: (line) => console.log(line) });

export function registerConnectorIpc(getWindow: () => BrowserWindow | null): void {
  ipcMain.handle('getConnectorStatus', () => host.getStatus());
  ipcMain.handle('approveConnector', (_e, code: string) => host.approve(code));
  ipcMain.handle('denyConnector', (_e, code: string) => host.deny(code));
  ipcMain.handle('revokeConnector', (_e, grantId: string) => host.revoke(grantId));
  let seen = new Set<string>();
  host.onChange((status: ConnectorHostStatus) => {
    getWindow()?.webContents.send('connector:changed', status);
    // Non-secret state for the Lead's ai-assistant guide check (settings-control/guides.ts).
    writeConnectorStatusSnapshot(status);
    // The person is in a browser waiting on this Mac: say so outside the window too.
    for (const p of status.pending) {
      if (seen.has(p.code) || !Notification.isSupported()) continue;
      new Notification({
        title: `${p.clientName} wants to use Sideboard`,
        body: `Code ${p.code}. Approve it in Needs you if it matches the page.`,
      }).show();
    }
    seen = new Set(status.pending.map((p) => p.code));
  });
}

/** Start, restart (port change), or stop the child to match the setting. */
export function syncConnectorHost(): void {
  host.syncWithSettings();
}

export function stopConnectorHost(): void {
  host.stop();
}
