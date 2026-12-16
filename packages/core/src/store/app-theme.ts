/**
 * Settings → Appearance → Theme. Node-free so the desktop renderer and main
 * process share one definition.
 *
 * - `system` (default): follow macOS Light / Dark
 * - `light` / `dark`: fixed
 *
 * The desktop main process applies it as Electron `nativeTheme.themeSource`,
 * which drives `prefers-color-scheme` (and so the palettes in
 * apps/desktop/src/renderer/src/styles/theme.css) in every window.
 */
export type AppTheme = 'system' | 'light' | 'dark';

export const APP_THEMES = ['system', 'light', 'dark'] as const;

export const APP_THEME_DEFAULT: AppTheme = 'system';

export function isAppTheme(value: unknown): value is AppTheme {
  return value === 'system' || value === 'light' || value === 'dark';
}

/** The saved theme, or {@link APP_THEME_DEFAULT} when unset or invalid. */
export function resolveAppTheme(value: unknown): AppTheme {
  return isAppTheme(value) ? value : APP_THEME_DEFAULT;
}
