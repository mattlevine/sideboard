// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ArtifactPane } from './ArtifactPane';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Monaco does not load under happy-dom.
vi.mock('./CodeView', () => ({ CodeView: () => null }));

let root: Root | null = null;
afterEach(() => act(() => root?.unmount()));

describe('a message asking the artifact pane to open a link', () => {
  it('opens a link only after a click in its own frame', async () => {
    const openExternal = vi.fn(async (_url: string) => {});
    (window as unknown as { sideboard: object }).sideboard = {
      openExternal,
      // happy-dom logs that it loads no iframe page; the frame's window is stubbed below.
      publishArtifactPreview: async () => ({ url: 'sideboard-artifact://a/1' }),
      clearArtifactPreview: async () => {},
    };
    root = createRoot(document.body.appendChild(document.createElement('div')));
    const artifact = { id: 'a', kind: 'html', title: 'A', content: '<p>x</p>' } as never;
    await act(async () => root!.render(createElement(ArtifactPane, { artifact, onClose: () => {} })));
    await vi.waitFor(() => expect(document.querySelector('iframe')).not.toBeNull());
    const frame = {};
    Object.defineProperty(document.querySelector('iframe')!, 'contentWindow', { value: frame });

    const post = (url: string, clicked: boolean, source: object = frame) => {
      const event = new MessageEvent('message', { data: { type: 'sideboard-artifact-open-external', url } });
      Object.defineProperty(event, 'source', { value: source });
      Object.defineProperty(event, 'userActivation', { value: { isActive: clicked } });
      window.dispatchEvent(event);
    };
    post('https://example.com', false);
    post('https://example.com', true, {});
    post('x-apple.systempreferences:com.apple.preference', true);
    expect(openExternal).not.toHaveBeenCalled();
    post('https://example.com', true);
    expect(openExternal.mock.calls).toEqual([['https://example.com']]);
  });
});
