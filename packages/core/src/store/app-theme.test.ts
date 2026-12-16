import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { APP_THEMES, isAppTheme, resolveAppTheme } from './app-theme.js';

describe('app theme', () => {
  it('accepts only system, light and dark', () => {
    expect(APP_THEMES).toEqual(['system', 'light', 'dark']);
    for (const t of APP_THEMES) expect(isAppTheme(t)).toBe(true);
    for (const bad of ['auto', 'Light', '', null, undefined, 1]) expect(isAppTheme(bad)).toBe(false);
  });

  it('resolves unset or unknown values to system', () => {
    expect(resolveAppTheme(undefined)).toBe('system');
    expect(resolveAppTheme('sepia')).toBe('system');
    expect(resolveAppTheme('light')).toBe('light');
  });
});

describe('app theme setting persistence', () => {
  const prevHome = process.env.HOME;

  afterEach(() => {
    process.env.HOME = prevHome;
    vi.resetModules();
  });

  async function load() {
    const home = mkdtempSync(join(tmpdir(), 'sb-app-theme-'));
    process.env.HOME = home;
    return { home, mod: await import('./app-settings.js') };
  }

  it('defaults to system', async () => {
    const { mod } = await load();
    expect(mod.loadAppSettings().advanced.theme).toBeUndefined();
    expect(mod.appTheme()).toBe('system');
  });

  it('saves the theme, survives a reload, and ignores invalid patches', async () => {
    const { mod } = await load();
    expect(mod.updateAdvancedSettings({ theme: 'light' }).advanced.theme).toBe('light');

    vi.resetModules();
    const fresh = await import('./app-settings.js');
    expect(fresh.appTheme()).toBe('light');

    expect(fresh.updateAdvancedSettings({ theme: 'sepia' as never }).advanced.theme).toBe('light');
    expect(fresh.updateAdvancedSettings({ showCost: true }).advanced.theme).toBe('light');
    expect(fresh.updateAdvancedSettings({ theme: 'dark' }).advanced.theme).toBe('dark');
    expect(fresh.updateAdvancedSettings({ theme: 'system' }).advanced.theme).toBe('system');
    expect(fresh.appTheme()).toBe('system');
  });

  it('drops a hand-edited invalid theme on load', async () => {
    const { home, mod } = await load();
    mod.updateAdvancedSettings({ theme: 'dark' });
    const file = mod.appSettingsPath();
    const raw = JSON.parse(readFileSync(file, 'utf8'));
    raw.advanced.theme = 'neon';
    writeFileSync(file, JSON.stringify(raw));
    expect(home).toBeTruthy();

    vi.resetModules();
    const fresh = await import('./app-settings.js');
    expect(fresh.loadAppSettings().advanced.theme).toBeUndefined();
    expect(fresh.appTheme()).toBe('system');
  });
});
