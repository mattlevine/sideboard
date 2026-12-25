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
  it('opens http, https and mailto, and nothing else', async () => {
    const openExternal = vi.fn(async (_url: string) => {});
    (window as unknown as { sideboard: object }).sideboard = {
      openExternal,
      publishArtifactPreview: async () => ({ url: 'sideboard-artifact://a/1' }),
      clearArtifactPreview: async () => {},
    };
    root = createRoot(document.body.appendChild(document.createElement('div')));
    const artifact = { id: 'a', kind: 'text', title: 'A', content: 'x' } as never;
    await act(async () => root!.render(createElement(ArtifactPane, { artifact, onClose: () => {} })));

    const post = (url: unknown) =>
      window.dispatchEvent(new MessageEvent('message', { data: { type: 'sideboard-artifact-open-external', url } }));
    for (const url of [
      'x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension',
      'file:///Applications',
      'vscode://file/x',
      'javascript:alert(1)',
      42,
    ]) {
      post(url);
    }
    expect(openExternal).not.toHaveBeenCalled();
    post(' https://example.com ');
    post('mailto:a@example.com');
    expect(openExternal.mock.calls).toEqual([['https://example.com'], ['mailto:a@example.com']]);
  });
});
