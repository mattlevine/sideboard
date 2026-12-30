// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { FileEditor } from './FileEditor';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

afterEach(() => vi.restoreAllMocks());

describe('FileEditor on a file outside the chat’s folder', () => {
  it('reads by absolute path, watches and diffs nothing, and says when it is missing', async () => {
    const sideboard = {
      readOutsideFile: vi.fn(async () => {
        throw new Error(
          "Error invoking remote method 'readOutsideFile': Error: File not found: /Users/alex/gone.txt",
        );
      }),
      readFile: vi.fn(),
      getDiff: vi.fn(),
      watchOpenFile: vi.fn(),
      unwatchOpenFile: vi.fn(async () => undefined),
      onOpenFileChanged: () => () => undefined,
    };
    (window as unknown as { sideboard: unknown }).sideboard = sideboard;
    const container = document.createElement('div');
    const root = createRoot(container);
    await act(async () =>
      root.render(
        createElement(FileEditor, {
          threadId: 'lead',
          path: '/Users/alex/gone.txt',
          worktreePath: '/Users/alex/.sideboard/global',
          onClose: () => undefined,
        }),
      ),
    );
    expect(container.querySelector('.empty')?.textContent).toBe('File not found: /Users/alex/gone.txt');
    expect(sideboard.readOutsideFile).toHaveBeenCalledWith('/Users/alex/gone.txt');
    expect(sideboard.readFile).not.toHaveBeenCalled();
    expect(sideboard.getDiff).not.toHaveBeenCalled();
    expect(sideboard.watchOpenFile).not.toHaveBeenCalled();
    act(() => root.unmount());
  });
});
