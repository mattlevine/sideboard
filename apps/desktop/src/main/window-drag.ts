import { BrowserWindow, ipcMain, screen, type IpcMainInvokeEvent } from 'electron';
import { currentSystemVersion, needsManualWindowDrag } from './window-drag-policy';

type DragPoint = { screenX: number; screenY: number };

type DragState = {
  startMouse: DragPoint;
  startPos: { x: number; y: number };
};

const dragBySender = new WeakMap<Electron.WebContents, DragState>();

function windowFromEvent(event: IpcMainInvokeEvent): BrowserWindow | null {
  return BrowserWindow.fromWebContents(event.sender);
}

function clampPosition(win: BrowserWindow, x: number, y: number): { x: number; y: number } {
  const bounds = win.getBounds();
  const display = screen.getDisplayMatching(bounds);
  const { workArea } = display;
  // Keep a strip of the titlebar inside the work area so the window isn't lost.
  const minVisible = 40;
  const maxX = workArea.x + workArea.width - minVisible;
  const minX = workArea.x + minVisible - bounds.width;
  const maxY = workArea.y + workArea.height - minVisible;
  const minY = workArea.y;
  return {
    x: Math.min(maxX, Math.max(minX, Math.round(x))),
    y: Math.min(maxY, Math.max(minY, Math.round(y))),
  };
}

export function registerWindowDragIpc(): void {
  ipcMain.handle('needsManualWindowDrag', () =>
    needsManualWindowDrag(currentSystemVersion()),
  );

  ipcMain.handle('windowDragStart', (event, point: DragPoint) => {
    const win = windowFromEvent(event);
    if (!win || win.isDestroyed()) return;
    if (typeof point?.screenX !== 'number' || typeof point?.screenY !== 'number') return;
    const [x, y] = win.getPosition();
    dragBySender.set(event.sender, {
      startMouse: { screenX: point.screenX, screenY: point.screenY },
      startPos: { x, y },
    });
  });

  ipcMain.handle('windowDragMove', (event, point: DragPoint) => {
    const win = windowFromEvent(event);
    if (!win || win.isDestroyed()) return;
    const state = dragBySender.get(event.sender);
    if (!state) return;
    if (typeof point?.screenX !== 'number' || typeof point?.screenY !== 'number') return;
    if (win.isMaximized()) win.unmaximize();
    const next = clampPosition(
      win,
      state.startPos.x + (point.screenX - state.startMouse.screenX),
      state.startPos.y + (point.screenY - state.startMouse.screenY),
    );
    win.setPosition(next.x, next.y);
  });

  ipcMain.handle('windowDragEnd', (event) => {
    dragBySender.delete(event.sender);
  });

  ipcMain.handle('windowDragToggleMaximize', (event) => {
    const win = windowFromEvent(event);
    if (!win || win.isDestroyed()) return;
    dragBySender.delete(event.sender);
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
}
