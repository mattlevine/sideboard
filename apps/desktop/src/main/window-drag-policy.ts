/**
 * macOS 27.2+ breaks AppKit `performWindowDragWithEvent:` for custom titlebars
 * (Electron/Chromium `-webkit-app-region: drag`). Finder/Safari still work;
 * Chrome/Cursor/Sideboard do not until Apple fixes WindowServer.
 *
 * Override with SIDEBOARD_MANUAL_WINDOW_DRAG=1|0.
 */
export function needsManualWindowDrag(
  systemVersion: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'darwin') return false;
  if (env.SIDEBOARD_MANUAL_WINDOW_DRAG === '1') return true;
  if (env.SIDEBOARD_MANUAL_WINDOW_DRAG === '0') return false;
  const match = /^(\d+)\.(\d+)/.exec(systemVersion.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 27 || (major === 27 && minor >= 2);
}

export function currentSystemVersion(): string {
  return typeof process.getSystemVersion === 'function' ? process.getSystemVersion() : '';
}
