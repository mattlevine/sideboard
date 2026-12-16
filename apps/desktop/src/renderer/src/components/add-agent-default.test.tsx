// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Thread } from '@sideboard-ai/core';
import { ChatTabs } from './ChatTabs';
import { WorktreeSidebarRow } from './WorktreeSidebarRow';
import { DEFAULTS_LOAD_ERROR } from '../lib/thread-defaults';

// Add agent (+) on an existing workspace opens a chat on the Settings → Agents
// default right away, with no agent picker (the composer chip switches agents).
// When Settings cannot be read it creates nothing and offers Retry: never a
// guessed agent with full autonomy.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const chat = {
  id: 'c1',
  title: 'billing: API',
  status: 'idle',
  sourceType: 'branch',
  sourceRef: 'main',
  branchName: 'thread/billing-api',
  repoPath: '/repo',
  worktreePath: '/wt',
  agent: 'claude',
  messages: [],
  queue: [],
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
} as unknown as Thread;

const SETTINGS = { defaults: { agent: 'codex', model: 'gpt-x', effort: 'low', autonomy: 'default' } };
const EXPECTED = { agent: 'codex', acpHarness: null, model: 'gpt-x', autonomy: 'default', effort: 'low', fast: false };

let container: HTMLElement;
let root: Root;
let getAppSettings: ReturnType<typeof vi.fn>;

beforeEach(() => {
  getAppSettings = vi.fn(() => Promise.resolve(SETTINGS));
  // Any other host call the row makes (diff stat, previews) resolves to nothing.
  (window as unknown as { sideboard: unknown }).sideboard = new Proxy(
    {},
    {
      get: (_t, key) =>
        key === 'getAppSettings' ? getAppSettings : () => Promise.resolve(undefined),
    },
  );
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function click(el: Element | null) {
  expect(el).toBeTruthy();
  await act(async () => {
    (el as HTMLElement).click();
  });
}

const noDialog = () => {
  expect(document.body.textContent).not.toContain('Choose agent');
  expect(document.querySelector('[role="dialog"]')).toBeNull();
};

describe('chat header Add agent (+)', () => {
  function render(onNewTab: (opts?: unknown) => void) {
    act(() => {
      root.render(createElement(ChatTabs, { chats: [chat], activeChatId: 'c1', onSelectChat: () => {}, onNewTab }));
    });
  }

  it('opens a new chat on the default agent without a picker', async () => {
    const onNewTab = vi.fn();
    render(onNewTab);
    await click(container.querySelector('button[aria-label="Add agent"]'));
    expect(onNewTab).toHaveBeenCalledTimes(1);
    expect(onNewTab).toHaveBeenCalledWith(EXPECTED);
    noDialog();
  });

  it('creates nothing when Settings cannot be read, then Retry creates it', async () => {
    getAppSettings.mockRejectedValueOnce(new Error('ipc down'));
    const onNewTab = vi.fn();
    render(onNewTab);
    await click(container.querySelector('button[aria-label="Add agent"]'));
    expect(onNewTab).not.toHaveBeenCalled();
    const alert = container.querySelector('.add-agent-error[role="alert"]');
    expect(alert?.textContent).toContain(DEFAULTS_LOAD_ERROR);
    noDialog();

    await click(container.querySelector('.add-agent-error-retry'));
    expect(onNewTab).toHaveBeenCalledTimes(1);
    expect(onNewTab).toHaveBeenCalledWith(EXPECTED);
    expect(container.querySelector('.add-agent-error')).toBeNull();
  });
});

describe('sidebar workspace row Add agent (+)', () => {
  function render(onAddAgent: (from: string, opts: unknown) => void, onSelect = vi.fn()) {
    act(() => {
      root.render(
        createElement(WorktreeSidebarRow, {
          primary: chat,
          group: [chat],
          worktreeLabel: 'billing: API',
          active: false,
          selected: false,
          selectedId: null,
          archiving: false,
          unread: false,
          onSelect,
          onAddAgent,
          multiSelected: new Set<string>(),
        }),
      );
    });
    return onSelect;
  }

  it('opens a new chat on the default agent without a picker', async () => {
    const onAddAgent = vi.fn();
    render(onAddAgent);
    await click(container.querySelector('button[title="Add agent"]'));
    expect(onAddAgent).toHaveBeenCalledTimes(1);
    expect(onAddAgent).toHaveBeenCalledWith('c1', EXPECTED);
    noDialog();
  });

  it('creates nothing when Settings cannot be read, then Retry creates it', async () => {
    getAppSettings.mockRejectedValueOnce(new Error('ipc down'));
    const onAddAgent = vi.fn();
    const onSelect = render(onAddAgent);
    await click(container.querySelector('button[title="Add agent"]'));
    expect(onAddAgent).not.toHaveBeenCalled();
    const alert = container.querySelector('.add-agent-error[role="alert"]');
    // The row is narrow: a short label, with the full message in the tooltip.
    expect(alert?.textContent).toContain("Defaults didn't load.");
    expect(alert?.getAttribute('title')).toBe(DEFAULTS_LOAD_ERROR);
    noDialog();

    await click(container.querySelector('.add-agent-error-retry'));
    expect(onAddAgent).toHaveBeenCalledTimes(1);
    expect(onAddAgent).toHaveBeenCalledWith('c1', EXPECTED);
    // Retry sits on the row: it must not also open the workspace.
    expect(onSelect).not.toHaveBeenCalled();
    expect(container.querySelector('.add-agent-error')).toBeNull();
  });
});
