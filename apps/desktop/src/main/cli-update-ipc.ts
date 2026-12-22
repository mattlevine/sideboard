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
  // Every read is broadcast too, so Settings and the sidebar notice never hold
  // different snapshots (a switch toggle or Refresh in Settings reaches the notice).
  ipcMain.handle('getAgentCliVersions', async (_e, opts?: { refresh?: boolean; fresh?: boolean }) => {
    ensureAgentPath();
    const snapshot = await getCliVersions({ refresh: Boolean(opts?.refresh), freshInstalled: Boolean(opts?.fresh) });
    send(snapshot);
    return snapshot;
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
    const snapshot = await getCliVersions();
    send(snapshot);
    return { snapshot, failed };
  });
  // An isolated Dev store does not arm (see cliAutoUpdateRunsHere): it cannot see
  // the installed app's switch or Claude turns, but shares the real CLI.
  armCliAutoUpdate({ onChange: send });
}

