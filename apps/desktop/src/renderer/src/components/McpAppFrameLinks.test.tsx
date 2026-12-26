// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ExternalLinkDialog, OPEN_ARM_MS } from './ExternalLinkDialog';
import { McpAppFrame } from './McpAppFrame';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  vi.useRealTimers();
});

const button = (name: string) =>
  [...document.querySelectorAll('[role="dialog"] button')].find((b) => b.textContent === name) as HTMLButtonElement;

describe('an MCP app card asking to open a link', () => {
  it('opens nothing until Open, for both kinds of request, and answers the card', async () => {
    const openExternal = vi.fn(async (_url: string) => {});
    (window as unknown as { sideboard: object }).sideboard = {
      openExternal,
      mcpUiLookup: async () => ({ server: 's', tool: 't', uri: 'ui://t', mimeType: 'text/html', html: '<p>x</p>', csp: '' }),
      publishMcpUiPreview: async () => ({ url: 'sideboard-mcp-ui://t/1' }),
      clearMcpUiPreview: async () => {},
    };
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(async () =>
      root!.render(
        createElement(
          Fragment,
          null,
          createElement(McpAppFrame, { toolCallId: 'c1', toolName: 'mcp__s__t', isError: false }),
          createElement(ExternalLinkDialog),
        ),
      ),
    );
    await vi.waitFor(() => expect(document.querySelector('iframe')).not.toBeNull());
    const replies: unknown[] = [];
    const frame = { postMessage: (message: unknown) => replies.push(message) };
    Object.defineProperty(document.querySelector('iframe')!, 'contentWindow', { value: frame });

    vi.useFakeTimers();
    const post = async (data: object) => {
      const event = new MessageEvent('message', { data });
      Object.defineProperty(event, 'source', { value: frame });
      await act(async () => void window.dispatchEvent(event));
    };
    const openLink = (id: number) =>
      post({ jsonrpc: '2.0', id, method: 'ui/open-link', params: { url: `https://example.com/${id}` } });

    await openLink(1);
    expect(document.querySelector('.external-link-url')?.textContent).toBe('https://example.com/1');
    await act(async () => button('Cancel').click());
    expect(openExternal).not.toHaveBeenCalled();
    expect(replies).toContainEqual(expect.objectContaining({ id: 1, error: expect.anything() }));

    await act(async () => void vi.advanceTimersByTime(5000));
    await openLink(2);
    await act(async () => void vi.advanceTimersByTime(OPEN_ARM_MS));
    await act(async () => button('Open').click());
    expect(replies).toContainEqual(expect.objectContaining({ id: 2, result: {} }));

    // The older `link` message.
    await post({ type: 'link', payload: { url: 'https://example.com/legacy' } });
    expect(openExternal).toHaveBeenCalledTimes(1);
    await act(async () => void vi.advanceTimersByTime(OPEN_ARM_MS));
    await act(async () => button('Open').click());
    expect(openExternal.mock.calls).toEqual([['https://example.com/2'], ['https://example.com/legacy']]);
  });
});
