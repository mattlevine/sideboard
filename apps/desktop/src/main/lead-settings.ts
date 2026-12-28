import { BrowserWindow, Notification } from 'electron';
import { loadAppSettings, onSettingsOutcome } from '@sideboard-ai/core';
import { cloudCopyingChanged } from './cloud-client';
import { syncComputerUseFromPatch } from './computer-use-bridge';
import { syncConnectorHost } from './connector-host';
import { applyNativeTheme } from './native-theme';

/**
 * A settings card the person answered (docs/system/safety.md "Settings the
 * Lead changes") was decided in this process, on their send path. For what
 * was actually saved, run the same side effects the Settings window's IPC
 * would, then tell every open window to reload settings. Confirmed but not
 * fully applied (failed, stale): tell the person, who answered expecting it.
 */
export function registerLeadSettings(deps: { setMaxConcurrent: (n: number) => void; syncCaffeinate: () => void }): () => void {
  return onSettingsOutcome(({ outcome, keys, note, request }) => {
    if ((outcome === 'failed' || outcome === 'stale') && Notification.isSupported()) {
      new Notification({ title: 'Settings not changed as asked', body: note ?? `${request.chatTitle}'s settings card could not be applied.` }).show();
    }
    // `keys` is what was actually saved (read back), even on a partial save.
    if (!keys.length) return;
    const settings = loadAppSettings();
    if (keys.includes('appearance.theme')) applyNativeTheme(settings.advanced.theme);
    if (keys.some((k) => k.startsWith('assistants.'))) syncConnectorHost();
    if (keys.includes('advanced.caffeinateWhileRunning')) deps.syncCaffeinate();
    if (keys.includes('advanced.maxConcurrent')) deps.setMaxConcurrent(settings.advanced.maxConcurrent ?? 5);
    if (keys.includes('advanced.computerUse')) syncComputerUseFromPatch({ computerUse: settings.advanced.computerUse === true });
    if (keys.includes('cloud.copyChats')) cloudCopyingChanged();
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('settings:changed', keys);
    }
  });
}
