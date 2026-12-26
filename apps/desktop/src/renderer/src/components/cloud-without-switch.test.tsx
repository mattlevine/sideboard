// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, type ReactElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CreateModal } from './CreateModal';
import { SettingsModal } from './SettingsModal';

// Cloud has no preview switch: Settings → Cloud is there for everyone and says how to set a
// host up, and New workspace offers Where: Cloud only once this Mac approved one.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

/** The bridge with these answers; every other call answers empty, and every subscription unsubscribes. */
function bridge(known: Record<string, unknown>) {
  const all: Record<string, unknown> = {
    getAppSettings: async () => ({ advanced: {}, integrations: {}, brightsy: {}, agents: {}, env: {} }),
    detectAgents: async () => [],
    listWorkspaces: async () => [],
    listRepoListeners: async () => [],
    ...known,
  };
  (window as unknown as { sideboard: unknown }).sideboard = new Proxy(all, {
    get: (target, key: string) => (key in target ? target[key] : /^on[A-Z]/.test(key) ? () => () => {} : () => Promise.resolve(null)),
  });
}

async function show(element: ReactElement) {
  act(() => root.render(element));
  for (let i = 0; i < 8; i++) await act(async () => await Promise.resolve());
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

const buttons = () => [...document.body.querySelectorAll('button')].map((b) => b.textContent?.trim() ?? '');

describe('New workspace → ··· → Where', () => {
  async function openMore(stack: { approved: boolean } | null) {
    bridge({ getCloudStack: async () => stack });
    await show(createElement(CreateModal, { onClose: () => {}, onCreated: () => {} }));
    await act(async () => document.body.querySelector<HTMLButtonElement>('button[aria-label="More options"]')!.click());
    expect(buttons()).toContain('Orchestration'); // the menu is open
  }

  it.each([
    ['there is no cloud host', null],
    ['a cloud host is not approved yet', { approved: false }],
  ])('offers no Cloud while %s', async (_name, stack) => {
    await openMore(stack);
    expect(buttons()).not.toContain('Cloud');
    expect(document.body.textContent).not.toContain('Where');
  });

  it('offers This Mac or Cloud once a cloud host is approved', async () => {
    await openMore({ approved: true });
    expect(document.body.textContent).toContain('Where');
    expect(buttons()).toContain('✓ This Mac');
    expect(buttons()).toContain('Cloud');
  });
});

describe('Settings → Cloud', () => {
  const navLabels = () => [...container.querySelectorAll('.settings-nav-btn')].map((b) => b.textContent?.trim());

  it('is there with no cloud host, and says how to set one up', async () => {
    bridge({ getCloudStack: async () => null });
    await show(createElement(SettingsModal, { onClose: () => {}, initialNav: 'cloud' }));
    expect(navLabels()).toContain('Cloud');
    const text = container.textContent ?? '';
    expect(text).toContain('No cloud host yet');
    expect(text).toContain('early');
    expect(text).toContain('your own Fly account');
    expect(text).toContain('sideboard cloud init --name <name> --org <fly-org> --sprites-org <sprites-org>');
    expect(text).toContain('sideboard cloud deploy --workspaces');
    // Claude runs on the subscription sign-in (§22.8 D4). Every key starts unchecked, so the steps still name Codex’s.
    expect(text).toContain('claude setup-token');
    expect(text).toContain('check OPENAI_API_KEY on the approval sheet');
  });

  const stack = {
    name: 'trial', release: '0.1.398', org: 'o', region: 'sjc', hostSize: 'shared-cpu-1x', image: null, code: null, approved: false,
    ownerSecret: 'none', secretsInCloud: 0, limits: { maxRunning: 3, maxMachines: 10, maxMachineHours: 100 }, provider: 'sprites',
    sprites: { maxMonthlyCents: 3000, spendLimitCents: 2000 },
  };

  it.each([
    ['with no cloud host', null],
    ['with a cloud host', stack],
  ])('keeps the preview’s security-limits line and link %s', async (_name, view) => {
    const openExternal = vi.fn(async () => {});
    bridge({ getCloudStack: async () => view, openExternal });
    await show(createElement(SettingsModal, { onClose: () => {}, initialNav: 'cloud' }));
    expect(container.textContent).toContain('Preview. Runs in your own Fly account; see the docs for the security limits.');
    const link = [...container.querySelectorAll('button')].find((b) => b.textContent === 'the docs')!;
    await act(async () => link.click());
    expect(openExternal).toHaveBeenCalledWith('https://github.com/mattlevine/sideboard/blob/main/docs/cloud-preview.md');
  });

  it('has no switch left in Settings → Advanced', async () => {
    bridge({ getCloudStack: async () => null });
    await show(createElement(SettingsModal, { onClose: () => {}, initialNav: 'advanced' }));
    expect(container.textContent).toContain('Computer use');
    expect(container.textContent).not.toContain('Cloud workspaces');
  });
});
