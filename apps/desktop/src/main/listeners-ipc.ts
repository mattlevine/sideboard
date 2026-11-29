import { ipcMain } from 'electron';
import {
  armListenerWatch,
  listRepoListenersForSettings,
  setRepoListenerEnabled,
} from '@sideboard-ai/core';

/** Settings list + person-only enable. Re-arms host runners after a toggle. */
export function registerListenersIpc(): void {
  ipcMain.handle('listRepoListeners', () => listRepoListenersForSettings());
  ipcMain.handle(
    'setRepoListenerEnabled',
    (_e, repoPath: string, id: string, enabled: boolean) => {
      setRepoListenerEnabled(repoPath, id, enabled === true);
      armListenerWatch();
      return listRepoListenersForSettings();
    },
  );
}
