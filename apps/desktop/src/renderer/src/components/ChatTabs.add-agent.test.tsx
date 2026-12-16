// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Thread } from '@sideboard-ai/core';
import { ChatTabs } from './ChatTabs';

// Add agent (+) on an existing workspace opens a chat on the Settings → Agents
// default right away. There is no agent picker; the composer chip switches agents.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const chat = {
  id: 'c1',
  title: 'billing: API',
  status: 'idle',
  sourceType: 'branch',
  repoPath: '/repo',
  worktreePath: '/wt',
  agent: 'claude',
  messages: [],
} as unknown as Thread;

let container: HTMLElement;
let root: Root;

beforeEach(() => {
  (window as unknown as { sideboard: unknown }).sideboard = {
    getAppSettings: () =>
      Promise.resolve({ defaults: { agent: 'codex', model: 'gpt-x', effort: 'low', autonomy: 'default' } }),
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('ChatTabs Add agent', () => {
  it('opens a new chat on the default agent without a picker', async () => {
    const onNewTab = vi.fn();
    act(() => {
      root.render(
        createElement(ChatTabs, { chats: [chat], activeChatId: 'c1', onSelectChat: () => {}, onNewTab }),
      );
    });
    const add = container.querySelector<HTMLButtonElement>('button[aria-label="Add agent"]');
    expect(add).toBeTruthy();
    await act(async () => {
      add!.click();
    });
    expect(onNewTab).toHaveBeenCalledTimes(1);
    expect(onNewTab).toHaveBeenCalledWith({
      agent: 'codex',
      acpHarness: null,
      model: 'gpt-x',
      autonomy: 'default',
      effort: 'low',
      fast: false,
    });
    expect(document.body.textContent).not.toContain('Choose agent');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});
