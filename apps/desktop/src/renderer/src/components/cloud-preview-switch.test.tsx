// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { AdvancedAppSettings } from '@sideboard-ai/core';
import { SettingsModal } from './SettingsModal';
import { cloudPreviewOn } from './CloudPreviewSetting';

// Settings → Advanced → Cloud workspaces (preview), docs/system/self-hosted-cloud.md §9.4:
// off by default, and Settings → Cloud exists only while it is on. Where: This Mac / Cloud
// in New workspace reads the same `cloudPreviewOn`.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
let advanced: AdvancedAppSettings;
const updateAdvancedSettings = vi.fn();

function settings() {
  return { advanced: { ...advanced }, integrations: {}, brightsy: {}, agents: {}, env: {} };
}

beforeEach(() => {
  advanced = {};
  updateAdvancedSettings.mockReset();
  updateAdvancedSettings.mockImplementation(async (patch: Partial<AdvancedAppSettings>) => {
    advanced = { ...advanced, ...patch };
    return settings();
  });
  const known: Record<string, unknown> = {
    getAppSettings: async () => settings(),
    detectAgents: async () => [],
    listWorkspaces: async () => [],
    listRepoListeners: async () => [],
    updateAdvancedSettings,
  };
  // Every other bridge call answers empty: this test is about one switch.
  (window as unknown as { sideboard: unknown }).sideboard = new Proxy(known, {
    get: (target, key: string) => (key in target ? target[key] : () => Promise.resolve(null)),
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function flush() {
  for (let i = 0; i < 5; i++) await act(async () => await Promise.resolve());
}

const navLabels = () => [...container.querySelectorAll('.settings-nav-btn')].map((b) => b.textContent?.trim());
const cloudSwitch = () => container.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Cloud workspaces (preview)"]');

describe('Settings → Advanced → Cloud workspaces (preview)', () => {
  it('is off when nothing set it', () => {
    expect(cloudPreviewOn(undefined)).toBe(false);
    expect(cloudPreviewOn({})).toBe(false);
    expect(cloudPreviewOn({ cloudWorkspacesPreview: false })).toBe(false);
    expect(cloudPreviewOn({ cloudWorkspacesPreview: true })).toBe(true);
  });

  it('shows the switch off, with no Cloud pane, and turning it on adds Settings → Cloud', async () => {
    act(() => root.render(createElement(SettingsModal, { onClose: () => {}, initialNav: 'advanced' })));
    await flush();

    const sw = cloudSwitch();
    expect(sw).not.toBeNull();
    expect(sw!.getAttribute('aria-checked')).toBe('false');
    expect(navLabels()).not.toContain('Cloud');
    expect(sw!.closest('.settings-toggle-row')?.textContent).toContain('Runs in your own Fly account');

    await act(async () => sw!.click());
    await flush();

    expect(updateAdvancedSettings).toHaveBeenCalledWith({ cloudWorkspacesPreview: true });
    expect(cloudSwitch()!.getAttribute('aria-checked')).toBe('true');
    expect(navLabels()).toContain('Cloud');

    await act(async () => cloudSwitch()!.click());
    await flush();
    expect(updateAdvancedSettings).toHaveBeenLastCalledWith({ cloudWorkspacesPreview: false });
    expect(navLabels()).not.toContain('Cloud');
  });
});
