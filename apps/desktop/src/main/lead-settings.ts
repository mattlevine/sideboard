import { BrowserWindow, Notification } from 'electron';
import { loadAppSettings, onSettingsOutcome } from '@sideboard-ai/core';
import { syncComputerUseFromPatch } from './computer-use-bridge';
import { syncConnectorHost } from './connector-host';
import { applyNativeTheme } from './native-theme';

/**
 * A settings card the person answered (docs/system/safety.md "Settings the
 * Lead changes") was decided in this process, on their send path. Applied: run
 * the same side effects the Settings window's IPC would, then tell every open
 * window to reload settings. Confirmed but not applied (failed, stale): tell
 * the person, who answered expecting a change.
 */
export function registerLeadSettings(deps: { setMaxConcurrent: (n: number) => void; syncCaffeinate: () => void }): () => void {
  return onSettingsOutcome(({ outcome, keys, note, request }) => {
    if (outcome !== 'applied') {
      if ((outcome === 'failed' || outcome === 'stale') && Notification.isSupported()) {
        new Notification({ title: 'Settings not changed', body: note ?? `${request.chatTitle}'s settings card could not be applied.` }).show();
      }
      return;
    }
    const settings = loadAppSettings();
    if (keys.includes('appearance.theme')) applyNativeTheme(settings.advanced.theme);
    if (keys.some((k) => k.startsWith('assistants.'))) syncConnectorHost();
    if (keys.includes('advanced.caffeinateWhileRunning')) deps.syncCaffeinate();
    if (keys.includes('advanced.maxConcurrent')) deps.setMaxConcurrent(settings.advanced.maxConcurrent ?? 5);
    if (keys.includes('advanced.computerUse')) syncComputerUseFromPatch({ computerUse: settings.advanced.computerUse === true });
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('settings:changed', keys);
    }
  });
}
