// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MarkdownMessage } from './MarkdownMessage';
import { openWorktreePathLink } from '../lib/reveal-worktree-path';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** An orchestrator chat's folder: the synthetic global one, not a git worktree. */
const GLOBAL = '/Users/alex/.sideboard/global';
const NOTES = '/Users/alex/some-folder/notes.txt';

let container: HTMLElement;
let root: Root;
const statPath = vi.fn(async () => 'missing' as const);
const statOutsideFile = vi.fn(async (path: string) => (path === NOTES ? 'file' : 'missing'));

beforeEach(() => {
  (window as unknown as { sideboard: unknown }).sideboard = { statPath, statOutsideFile };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

async function click(markdown: string, folder = GLOBAL) {
  const onOpenFile = vi.fn();
  act(() =>
    root.render(
      createElement(MarkdownMessage, {
        text: markdown,
        worktreePath: folder,
        onFileReferenceClick: (link) =>
          void openWorktreePathLink({ link, threadId: 'lead', worktreePath: folder, onOpenFile }),
      }),
    ),
  );
  const anchor = container.querySelector<HTMLAnchorElement>('a.md-file-link');
  expect(anchor?.textContent).toBe('read');
  await act(async () => anchor!.click());
  return onOpenFile;
}

describe('a chat link to a file outside the chat’s folder', () => {
  it.each([
    ['a deep link', `sideboard://file${NOTES}`],
    ['a deep link that keeps the leading slash', `sideboard://file/${NOTES}`],
    ['a plain markdown link', NOTES],
  ])('opens the absolute path from %s', async (_name, href) => {
    const onOpenFile = await click(`[read](${href})`);
    expect(onOpenFile).toHaveBeenCalledWith(NOTES, undefined);
  });

  it('keeps the line range', async () => {
    const onOpenFile = await click(`[read](sideboard://file${NOTES}#L12-L40)`);
    expect(onOpenFile).toHaveBeenCalledWith(NOTES, { startLine: 12, endLine: 40 });
  });

  it.each([
    ['a deep link', 'sideboard://file//Users/alex/project/tmp/report.txt'],
    ['a plain link', '/Users/alex/project/tmp/report.txt'],
  ])('keeps %s to a missing workspace file inside the workspace', async (_name, href) => {
    statOutsideFile.mockResolvedValue('file'); // `/tmp/report.txt` exists, and is another file.
    const onOpenFile = await click(`[read](${href})`, '/Users/alex/project');
    expect(onOpenFile).toHaveBeenCalledWith('tmp/report.txt', undefined);
    expect(statOutsideFile).not.toHaveBeenCalled();
  });

  it('keeps a deep link written with ./ inside the workspace', async () => {
    statOutsideFile.mockResolvedValue('file'); // `/tmp/report.txt` exists, and is another file.
    const onOpenFile = await click('[read](sideboard://file/./tmp/report.txt)', '/Users/alex/project');
    expect(onOpenFile).toHaveBeenCalledWith('tmp/report.txt', undefined);
    expect(statOutsideFile).not.toHaveBeenCalled();
  });

  it('keeps an escaped # in a plain link’s name and reads the range after it', async () => {
    const onOpenFile = await click('[read](/Users/alex/Notes%231.txt#L1)');
    expect(onOpenFile).toHaveBeenCalledWith('/Users/alex/Notes#1.txt', { startLine: 1 });
  });

  it('still opens the viewer when nothing is there, so it can say so', async () => {
    const onOpenFile = await click('[read](sideboard://file/Users/alex/gone.txt)');
    expect(onOpenFile).toHaveBeenCalledWith('/Users/alex/gone.txt', undefined);
  });
});
