/** Desktop IPC for moving the frameless window when CSS drag regions fail. */
export interface WindowDragIpc {
  /**
   * True when `-webkit-app-region: drag` cannot move the window (macOS 27.2+
   * `performWindowDragWithEvent:` regression). Renderer then moves via IPC.
   */
  needsManualWindowDrag(): Promise<boolean>;
  windowDragStart(point: { screenX: number; screenY: number }): Promise<void>;
  windowDragMove(point: { screenX: number; screenY: number }): Promise<void>;
  windowDragEnd(): Promise<void>;
  /** Double-click titlebar zoom (maximize / restore). */
  windowDragToggleMaximize(): Promise<void>;
}
