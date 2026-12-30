// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import type { Thread } from '@sideboard-ai/core';
import { OrchestratorPanel } from './OrchestratorPanel';

const threadPanel = vi.hoisted(() => vi.fn((_props: Record<string, unknown>) => null));
vi.mock('./ThreadPanel', () => ({ ThreadPanel: threadPanel }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.clearAllMocks());

describe('OrchestratorPanel', () => {
  it('hands the file viewer to its chat, so a file link there can open', async () => {
    (window as unknown as { sideboard: unknown }).sideboard = {
      listOrder: async () => null,
      onOrderChanged: () => () => undefined,
    };
    const filePane = {
      openFilePath: '/Users/alex/some-folder/notes.txt',
      openFileReveal: { startLine: 12, endLine: 40 },
      openFiles: ['/Users/alex/some-folder/notes.txt'],
      openFileView: 'edit' as const,
      onSelectFile: vi.fn(),
      onCloseFile: vi.fn(),
    };
    const thread = { id: 'lead', title: 'Lead', queue: [], status: 'idle' } as unknown as Thread;
    const root = createRoot(document.createElement('div'));
    await act(async () =>
      root.render(
        createElement(OrchestratorPanel, {
          thread,
          childThreads: [],
          worktreeChats: [thread],
          onRefresh: () => undefined,
          onSelectChild: () => undefined,
          onSelectChat: () => undefined,
          ...filePane,
        }),
      ),
    );
    expect(threadPanel.mock.lastCall?.[0]).toMatchObject(filePane);
    act(() => root.unmount());
  });
});
