/**
 * `sideboard://` links opened from outside the app: macOS hands them to
 * Sideboard (Info.plist `CFBundleURLTypes`, written by electron-builder
 * `protocols`). MCP App cards in Claude desktop and Codex desktop open
 * `sideboard://chat/<id>`; a terminal `open sideboard://chat/<id>` works too.
 *
 * Only chat links are honored from outside. Artifact and file links name a
 * pane in a chat the caller is already looking at, so they stay in-app.
 */
import { app, ipcMain, type BrowserWindow } from 'electron';

export const DEEP_LINK_SCHEME = 'sideboard';

const CHAT_LINK_RE = /^sideboard:\/\/(?:chat|thread)\/([A-Za-z0-9_-]{1,128})\/?$/i;

/** Chat id from `sideboard://chat/<id>` (legacy `thread/`), else null. */
export function chatIdFromDeepLink(url: string): string | null {
  return CHAT_LINK_RE.exec(String(url ?? '').trim())?.[1] ?? null;
}

let pendingChatId: string | null = null;

/**
 * Call at module load, before `ready`: on a cold launch macOS sends
 * `open-url` before `whenReady` resolves. `getWindow` shows and focuses the
 * main window, creating it when every window was closed; until the renderer
 * has loaded, the link waits for `deep-link:take`.
 */
export function installDeepLinks(getWindow: () => BrowserWindow | null): void {
  app.on('open-url', (event, url) => {
    event.preventDefault();
    const chatId = chatIdFromDeepLink(url);
    if (!chatId) return;
    const win = app.isReady() ? getWindow() : null;
    if (!win || win.isDestroyed() || win.webContents.isLoading()) {
      pendingChatId = chatId;
      return;
    }
    win.webContents.send('deep-link:chat', chatId);
  });

  ipcMain.handle('deep-link:take', () => {
    const chatId = pendingChatId;
    pendingChatId = null;
    return chatId;
  });

  // Dev builds would point the scheme at the bare Electron binary and steal
  // it from the installed app; only the packaged app claims it.
  if (app.isPackaged) app.setAsDefaultProtocolClient(DEEP_LINK_SCHEME);
}
