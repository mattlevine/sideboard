import { EventEmitter } from 'node:events';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const nativeTheme = Object.assign(new EventEmitter(), {
  themeSource: 'system' as 'system' | 'light' | 'dark',
  shouldUseDarkColors: true,
});

vi.mock('electron', () => ({ nativeTheme }));

const { applyNativeTheme, syncWindowBackgrounds, windowBackground, WINDOW_BACKGROUND } =
  await import('./native-theme');

describe('native theme', () => {
  beforeEach(() => {
    nativeTheme.themeSource = 'system';
    nativeTheme.shouldUseDarkColors = true;
    nativeTheme.removeAllListeners();
  });

  it('sets Electron themeSource from the saved setting', () => {
    expect(applyNativeTheme('light')).toBe('light');
    expect(nativeTheme.themeSource).toBe('light');
    expect(applyNativeTheme('dark')).toBe('dark');
    expect(nativeTheme.themeSource).toBe('dark');
  });

  it('falls back to system for an unset or unknown value', () => {
    nativeTheme.themeSource = 'dark';
    expect(applyNativeTheme(undefined)).toBe('system');
    expect(nativeTheme.themeSource).toBe('system');
    expect(applyNativeTheme('neon')).toBe('system');
  });

  it('paints the window with the resolved theme background', () => {
    expect(windowBackground()).toBe(WINDOW_BACKGROUND.dark);
    nativeTheme.shouldUseDarkColors = false;
    expect(windowBackground()).toBe(WINDOW_BACKGROUND.light);
  });

  it('repaints live windows when the theme changes', () => {
    const live = { isDestroyed: () => false, setBackgroundColor: vi.fn() };
    const gone = { isDestroyed: () => true, setBackgroundColor: vi.fn() };
    const stop = syncWindowBackgrounds(() => [live, gone, null] as never);
    nativeTheme.shouldUseDarkColors = false;
    nativeTheme.emit('updated');
    expect(live.setBackgroundColor).toHaveBeenCalledWith(WINDOW_BACKGROUND.light);
    expect(gone.setBackgroundColor).not.toHaveBeenCalled();
    stop();
    nativeTheme.emit('updated');
    expect(live.setBackgroundColor).toHaveBeenCalledTimes(1);
  });
});
