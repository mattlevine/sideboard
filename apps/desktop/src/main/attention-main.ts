import { app, ipcMain, Notification, type BrowserWindow } from 'electron';
import {
  baselineChatSeen,
  importChatSeen,
  listThreads,
  markChatSeen,
  markChatUnseen,
  notificationPrefs,
  pruneChatSeen,
  readChatSeenMap,
  readRightPaneLedgers,
  readThread,
  startAttentionWatch,
  writeRightPaneLedger,
} from '@sideboard-ai/core';
import { AttentionNotifier, AttentionOpenQueue, type DesktopNotice } from './attention-notify';

/**
 * The main process's part of the attention model (docs/system/attention.md):
 * the shared seen marks over IPC, and desktop notifications from attention
 * changes. Clicking a notification focuses the window and opens the chat
 * (or Needs you, for a burst).
 */
export function installAttention(opts: {
  window: () => BrowserWindow | null;
  visibleChatId: () => string | null;
  show: () => void;
}): void {
  // First run of the shared marks: history counts as seen. Later runs drop marks of deleted chats.
  try {
    const all = listThreads({ includeArchived: true });
    if (!baselineChatSeen(all)) pruneChatSeen(all.map((t) => t.id));
  } catch {
    // A missing store dir is created on the next write.
  }
  ipcMain.handle('getChatSeen', () => readChatSeenMap());
  ipcMain.handle('markChatSeen', (_e, id: string, at: string) => markChatSeen(String(id), String(at)));
  ipcMain.handle('markChatUnseen', (_e, id: string) => {
    const thread = readThread(String(id));
    return thread ? markChatUnseen(thread) : false;
  });
  ipcMain.handle('importChatSeen', (_e, map: Record<string, string>) =>
    importChatSeen(map && typeof map === 'object' ? map : {}),
  );
  // The side column's per-chat open tabs and closes (renderer lib/right-pane-ledger.ts).
  ipcMain.handle('getRightPaneLedgers', () => readRightPaneLedgers());
  ipcMain.handle('setRightPaneLedger', (_e, id: string, ledger: unknown) =>
    writeRightPaneLedger(String(id), ledger ?? null),
  );

  // A click's destination waits here until the renderer takes it (a closed window is recreated first).
  const opens = new AttentionOpenQueue();
  ipcMain.handle('attention:take-open', () => opens.take());

  // Live notifications, so a click handler is not collected before it fires.
  const shown = new Set<Notification>();
  const showNotice = (notice: DesktopNotice) => {
    if (!Notification.isSupported()) return;
    const note = new Notification({ title: notice.title, body: notice.body });
    shown.add(note);
    note.on('click', () => {
      shown.delete(note);
      opens.push({ chatId: notice.chatId });
      opts.show();
      const win = opts.window();
      if (win && !win.isDestroyed() && !win.webContents.isLoading()) win.webContents.send('app:open-attention');
    });
    note.on('close', () => shown.delete(note));
    note.show();
  };
  const notifier = new AttentionNotifier({
    prefs: () => notificationPrefs(),
    focus: () => ({ focused: opts.window()?.isFocused() ?? false, visibleChatId: opts.visibleChatId() }),
    thread: (id) => readThread(id),
    show: showNotice,
  });
  const stop = startAttentionWatch({ onNotes: (notes) => notifier.push(notes) });
  app.once('will-quit', () => {
    stop();
    notifier.dispose();
  });
}
