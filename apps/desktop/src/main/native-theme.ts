import { nativeTheme, type BrowserWindow } from 'electron';
import { resolveAppTheme, type AppTheme } from '@sideboard-ai/core';

/**
 * Window fill before the renderer paints, per resolved theme. Matches `--bg`
 * in apps/desktop/src/renderer/src/styles/theme.css so opening or switching
 * themes never flashes the other color.
 */
export const WINDOW_BACKGROUND = { dark: '#121212', light: '#ffffff' } as const;

/**
 * Settings → Appearance → Theme → Electron. `themeSource` drives
 * `prefers-color-scheme` in every renderer (the palettes switch there), plus
 * native menus, scrollbars, and the title bar. Returns the applied value.
 */
export function applyNativeTheme(theme: unknown): AppTheme {
  const source = resolveAppTheme(theme);
  if (nativeTheme.themeSource !== source) nativeTheme.themeSource = source;
  return source;
}

/** The window background for the theme Electron resolved (System follows macOS). */
export function windowBackground(): string {
  return nativeTheme.shouldUseDarkColors ? WINDOW_BACKGROUND.dark : WINDOW_BACKGROUND.light;
}

/** Repaint window backgrounds when the resolved theme changes (setting or macOS). */
export function syncWindowBackgrounds(windows: () => Array<BrowserWindow | null>): () => void {
  const onUpdated = () => {
    const color = windowBackground();
    for (const win of windows()) {
      if (win && !win.isDestroyed()) win.setBackgroundColor(color);
    }
  };
  nativeTheme.on('updated', onUpdated);
  return () => nativeTheme.off('updated', onUpdated);
}
