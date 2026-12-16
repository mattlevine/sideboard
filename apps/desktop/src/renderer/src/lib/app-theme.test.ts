import { afterEach, describe, expect, it, vi } from 'vitest';
import { THEME_OPTIONS, resolvedTheme, subscribeResolvedTheme, xtermTheme } from './app-theme';

function stubMatchMedia(dark: boolean) {
  const listeners = new Set<() => void>();
  const query = {
    matches: dark,
    addEventListener: (_: string, fn: () => void) => listeners.add(fn),
    removeEventListener: (_: string, fn: () => void) => listeners.delete(fn),
  };
  vi.stubGlobal('window', { matchMedia: () => query });
  return {
    set(next: boolean) {
      query.matches = next;
      for (const fn of listeners) fn();
    },
    listeners,
  };
}

describe('app theme (renderer)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('offers System, Light, and Dark, System first', () => {
    expect(THEME_OPTIONS.map((o) => o.value)).toEqual(['system', 'light', 'dark']);
  });

  it('reads the resolved theme from prefers-color-scheme (set by nativeTheme)', () => {
    const mq = stubMatchMedia(false);
    expect(resolvedTheme()).toBe('light');
    mq.set(true);
    expect(resolvedTheme()).toBe('dark');
  });

  it('notifies on a flip and unsubscribes cleanly', () => {
    const mq = stubMatchMedia(true);
    const onChange = vi.fn();
    const stop = subscribeResolvedTheme(onChange);
    mq.set(false);
    expect(onChange).toHaveBeenCalledTimes(1);
    stop();
    expect(mq.listeners.size).toBe(0);
  });

  it('builds the xterm theme from the terminal and ANSI tokens', () => {
    const read = (name: string) => `value-of${name}`;
    const t = xtermTheme(read as never);
    expect(t.background).toBe('value-of--term-bg');
    expect(t.foreground).toBe('value-of--term-fg');
    expect(t.cursorAccent).toBe('value-of--term-bg');
    expect(t.brightWhite).toBe('value-of--ansi-bright-white');
    expect(Object.keys(t)).toHaveLength(21);
  });
});
