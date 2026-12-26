// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ArtifactPane } from './ArtifactPane';
import { ARM_MS } from '@sideboard/mcp-ui';
import { FrameConfirmDialog } from './FrameConfirmDialog';
import { requestExternalLink } from '../lib/frame-confirm';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// Monaco does not load under happy-dom.
vi.mock('./CodeView', () => ({ CodeView: () => null }));

let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  vi.useRealTimers();
});

const URL_ = 'https://example.com/a?b=1';
const button = (name: string) =>
  [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === name) as HTMLButtonElement;

describe('a message asking the artifact pane to open a link', () => {
  it('shows the URL, and opens it only on Open', async () => {
    const openExternal = vi.fn(async (_url: string) => {});
    (window as unknown as { sideboard: object }).sideboard = {
      openExternal,
      // happy-dom logs that it loads no iframe page; the frame's window is stubbed below.
      publishArtifactPreview: async () => ({ url: 'sideboard-artifact://a/1' }),
      clearArtifactPreview: async () => {},
    };
    root = createRoot(document.body.appendChild(document.createElement('div')));
    const artifact = { id: 'a', kind: 'html', title: 'A', content: '<p>x</p>' } as never;
    await act(async () =>
      root!.render(
        createElement(Fragment, null, createElement(ArtifactPane, { artifact, onClose: () => {} }), createElement(FrameConfirmDialog)),
      ),
    );
    await vi.waitFor(() => expect(document.querySelector('iframe')).not.toBeNull());
    const frame = {};
    Object.defineProperty(document.querySelector('iframe')!, 'contentWindow', { value: frame });

    vi.useFakeTimers();
    const post = async (url: string, source: object = frame) => {
      const event = new MessageEvent('message', { data: { type: 'sideboard-artifact-open-external', url } });
      Object.defineProperty(event, 'source', { value: source });
      await act(async () => void window.dispatchEvent(event));
    };

    await post(URL_, {});
    await post('x-apple.systempreferences:com.apple.preference');
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    await post(URL_);
    expect(document.querySelector('.external-link-url')?.textContent).toBe(URL_);
    expect(document.querySelector('.external-link-url strong')?.textContent).toBe('example.com');
    expect(document.activeElement).toBe(button('Cancel'));
    // Open is not live yet.
    expect(button('Open').disabled).toBe(true);
    await act(async () => button('Open').click());
    await act(async () => button('Cancel').click());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(openExternal).not.toHaveBeenCalled();

    await act(async () => void vi.advanceTimersByTime(5000));
    await post(URL_);
    await act(async () => void vi.advanceTimersByTime(ARM_MS));
    await act(async () => button('Open').click());
    expect(openExternal.mock.calls).toEqual([[URL_]]);
  });

  it('starts the wait for Open again on each press, and lists every mail recipient', async () => {
    const openExternal = vi.fn(async (_url: string) => {});
    (window as unknown as { sideboard: object }).sideboard = { openExternal };
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(async () => root!.render(createElement(FrameConfirmDialog)));
    vi.useFakeTimers();
    const url = 'mailto:a@x.com?cc=b@x.com&bcc=c@x.com';
    await act(async () => void requestExternalLink(url, 'x', {}));
    expect(document.querySelector('.external-link-host')?.textContent).toBe(
      'Email to 3 recipients: to a@x.com · cc b@x.com · bcc c@x.com',
    );
    for (const type of ['pointerdown', 'keydown', 'pointerdown', 'keydown']) {
      await act(async () => void vi.advanceTimersByTime(ARM_MS - 100));
      await act(async () => void window.dispatchEvent(new Event(type)));
      expect(button('Open').disabled).toBe(true);
    }
    await act(async () => void vi.advanceTimersByTime(ARM_MS));
    expect(button('Open').disabled).toBe(false);
    await act(async () => button('Cancel').click());
    expect(openExternal).not.toHaveBeenCalled();
  });
});
