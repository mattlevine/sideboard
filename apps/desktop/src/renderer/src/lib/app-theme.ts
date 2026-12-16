import { useSyncExternalStore } from 'react';
import type { AppTheme } from '@sideboard/app-theme';

/** The palette in use right now (System resolved by macOS). */
export type ResolvedTheme = 'light' | 'dark';

/** Labels for Settings → Appearance → Theme. */
export const THEME_OPTIONS: ReadonlyArray<{ value: AppTheme; label: string }> = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
];

const DARK_QUERY = '(prefers-color-scheme: dark)';

function darkQuery(): MediaQueryList | null {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(DARK_QUERY)
    : null;
}

/**
 * The main process sets Electron `nativeTheme.themeSource` from the setting,
 * so `prefers-color-scheme` is the single answer here (and in theme.css).
 */
export function resolvedTheme(): ResolvedTheme {
  const q = darkQuery();
  return q && !q.matches ? 'light' : 'dark';
}

export function subscribeResolvedTheme(onChange: () => void): () => void {
  const q = darkQuery();
  if (!q) return () => {};
  q.addEventListener('change', onChange);
  return () => q.removeEventListener('change', onChange);
}

/** Re-renders when the theme flips (setting change or macOS appearance). */
export function useResolvedTheme(): ResolvedTheme {
  return useSyncExternalStore(subscribeResolvedTheme, resolvedTheme, () => 'dark');
}

/**
 * A palette token's current value (`themeToken('--bg')` → `#121212`), for
 * libraries that take colors in JS (xterm, Monaco, Mermaid). Read it after a
 * theme change, not once at import.
 */
export function themeToken(name: `--${string}`, el: Element = document.documentElement): string {
  return getComputedStyle(el).getPropertyValue(name).trim();
}

/** xterm.js theme from the --term-* and --ansi-* tokens. */
export function xtermTheme(read: (name: `--${string}`) => string = themeToken) {
  return {
    background: read('--term-bg'),
    foreground: read('--term-fg'),
    cursor: read('--term-fg'),
    cursorAccent: read('--term-bg'),
    selectionBackground: read('--term-selection'),
    black: read('--ansi-black'),
    red: read('--ansi-red'),
    green: read('--ansi-green'),
    yellow: read('--ansi-yellow'),
    blue: read('--ansi-blue'),
    magenta: read('--ansi-magenta'),
    cyan: read('--ansi-cyan'),
    white: read('--ansi-white'),
    brightBlack: read('--ansi-bright-black'),
    brightRed: read('--ansi-bright-red'),
    brightGreen: read('--ansi-bright-green'),
    brightYellow: read('--ansi-bright-yellow'),
    brightBlue: read('--ansi-bright-blue'),
    brightMagenta: read('--ansi-bright-magenta'),
    brightCyan: read('--ansi-bright-cyan'),
    brightWhite: read('--ansi-bright-white'),
  };
}
