import { ipcMain, type BrowserWindow } from 'electron';
import {
  applySharedAppEnvironment,
  armCliAutoUpdate,
  ensureAgentPath,
  getCliVersions,
  installAgent,
  invalidateInstalledCliVersions,
  type CliUpdateId,
  type CliVersionsSnapshot,
} from '@sideboard-ai/core';

/**
 * Settings → Agents versions, the outdated-CLI notice, and the idle Claude
 * Code updater (core `host/cli-auto-update.ts`). Main owns desktop-host.pid,
 * so it is the process that runs the timer.
 */
export function registerCliUpdateIpc(window: () => BrowserWindow | null): void {
  const send = (snapshot: CliVersionsSnapshot) => {
    const win = window();
    if (win && !win.isDestroyed()) win.webContents.send('agentCli:versions', snapshot);
  };
  ipcMain.handle('getAgentCliVersions', (_e, opts?: { refresh?: boolean; fresh?: boolean }) => {
    ensureAgentPath();
    return getCliVersions({ refresh: Boolean(opts?.refresh), freshInstalled: Boolean(opts?.fresh) });
  });
  ipcMain.handle('updateAgentClis', async (_e, ids: CliUpdateId[]) => {
    ensureAgentPath();
    applySharedAppEnvironment(process.env);
    const failed: Array<{ id: CliUpdateId; message: string }> = [];
    for (const id of ids) {
      const result = await installAgent(id);
      if (!result.ok && !result.openedTerminal) failed.push({ id, message: result.message });
    }
    invalidateInstalledCliVersions();
    const snapshot = await getCliVersions({ freshInstalled: true });
    send(snapshot);
    return { snapshot, failed };
  });
  armCliAutoUpdate({ onChange: send });
}

