// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Fragment } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ARM_MS } from '@sideboard/mcp-ui';
import { FrameConfirmDialog } from './FrameConfirmDialog';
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
          createElement(FrameConfirmDialog),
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
    await act(async () => void vi.advanceTimersByTime(ARM_MS));
    await act(async () => button('Open').click());
    expect(replies).toContainEqual(expect.objectContaining({ id: 2, result: {} }));

    // The older `link` message.
    await post({ type: 'link', payload: { url: 'https://example.com/legacy' } });
    expect(openExternal).toHaveBeenCalledTimes(1);
    await act(async () => void vi.advanceTimersByTime(ARM_MS));
    await act(async () => button('Open').click());
    expect(openExternal.mock.calls).toEqual([['https://example.com/2'], ['https://example.com/legacy']]);
  });

  it('sends a chat message only after a click in the card and Send, exactly as shown', async () => {
    const sendMcpAppMessage = vi.fn(async (_threadId: string, _text: string) => {});
    (window as unknown as { sideboard: object }).sideboard = {
      sendMcpAppMessage,
      mcpUiLookup: async () => ({ server: 's', tool: 't', uri: 'ui://t', mimeType: 'text/html', html: '<p>x</p>', csp: '' }),
      publishMcpUiPreview: async () => ({ url: 'sideboard-mcp-ui://t/1' }),
      clearMcpUiPreview: async () => {},
    };
    let pageActivated = false;
    Object.defineProperty(navigator, 'userActivation', { configurable: true, value: { get isActive() { return pageActivated; } } });
    root = createRoot(document.body.appendChild(document.createElement('div')));
    await act(async () =>
      root!.render(
        createElement(
          Fragment,
          null,
          createElement(McpAppFrame, { toolCallId: 'c2', toolName: 'mcp__s__t', isError: false, threadId: 'chat-1' }),
          createElement(FrameConfirmDialog),
        ),
      ),
    );
    await vi.waitFor(() => expect(document.querySelector('iframe')).not.toBeNull());
    const iframe = document.querySelector('iframe')!;
    const replies: unknown[] = [];
    const frame = { postMessage: (message: unknown) => replies.push(message) };
    Object.defineProperty(iframe, 'contentWindow', { value: frame });
    let focused: Element = document.body;
    Object.defineProperty(document, 'activeElement', { configurable: true, get: () => focused });

    vi.useFakeTimers();
    const post = async (data: object, clicked = false) => {
      const event = new MessageEvent('message', { data });
      Object.defineProperty(event, 'source', { value: frame });
      Object.defineProperty(event, 'userActivation', { value: clicked ? { isActive: true } : null });
      await act(async () => void window.dispatchEvent(event));
    };
    const message = (id: number, text: string) => ({ jsonrpc: '2.0', id, method: 'ui/message', params: { content: { text } } });
    const dialog = () => document.querySelector('[role="dialog"]');

    // No click: not on load, not after a click elsewhere in the app, not with focus alone.
    await post(message(1, 'unasked'));
    pageActivated = true;
    await post(message(2, 'unasked'));
    pageActivated = false;
    focused = iframe;
    await post(message(3, 'unasked'));
    await post({ type: 'prompt', payload: { prompt: 'unasked' } });
    expect(dialog()).toBeNull();
    for (const id of [1, 2, 3]) expect(replies).toContainEqual(expect.objectContaining({ id, error: expect.anything() }));

    // A click in the card, seen by the app's page.
    pageActivated = true;
    await post(message(4, 'do\u200b this'));
    expect(document.querySelector('.frame-confirm-message')?.textContent).toBe('do this');
    await act(async () => button('Cancel').click());
    expect(sendMcpAppMessage).not.toHaveBeenCalled();
    await act(async () => void vi.advanceTimersByTime(5000));

    // A click the card vouches for, and the older `prompt` message.
    await post({ type: 'prompt', payload: { prompt: 'and this' } }, true);
    expect(sendMcpAppMessage).not.toHaveBeenCalled();
    await act(async () => void vi.advanceTimersByTime(ARM_MS));
    await act(async () => button('Send').click());
    expect(sendMcpAppMessage.mock.calls).toEqual([['chat-1', 'and this']]);
    delete (document as { activeElement?: unknown }).activeElement;
  });

  it('holds a card\u2019s context until the person reviews it and presses Add', async () => {
    let refuse = false;
    const mcpUiUpdateModelContext = vi.fn(async (_threadId: string, _text: string) => {
      if (refuse) throw new Error('no');
    });
    (window as unknown as { sideboard: object }).sideboard = {
      mcpUiUpdateModelContext,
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
          createElement(McpAppFrame, { toolCallId: 'c3', toolName: 'mcp__s__t', isError: false, threadId: 'chat-1' }),
          createElement(FrameConfirmDialog),
        ),
      ),
    );
    await vi.waitFor(() => expect(document.querySelector('iframe')).not.toBeNull());
    const iframe = document.querySelector('iframe')!;
    const replies: unknown[] = [];
    const frame = { postMessage: (message: unknown) => replies.push(message) };
    Object.defineProperty(iframe, 'contentWindow', { value: frame });

    vi.useFakeTimers();
    const update = async (id: number, text: string) => {
      const data = { jsonrpc: '2.0', id, method: 'ui/update-model-context', params: { content: [{ type: 'text', text }] } };
      const event = new MessageEvent('message', { data });
      Object.defineProperty(event, 'source', { value: frame });
      // Even a click the card vouches for adds nothing by itself.
      Object.defineProperty(event, 'userActivation', { value: { isActive: true } });
      await act(async () => void window.dispatchEvent(event));
    };
    const offer = () => document.querySelector('.mcp-context-offer')!;
    const review = () => act(async () => offer().querySelector('button')!.click());
    const shown = () => document.querySelector('.frame-confirm-message')?.textContent;

    await update(1, 'picked\u200b B');
    expect(replies).toContainEqual(expect.objectContaining({ id: 1, result: {} }));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(mcpUiUpdateModelContext).not.toHaveBeenCalled();
    // The same iframe, so the card was not reloaded by the offer appearing.
    expect(document.querySelector('iframe')).toBe(iframe);

    await review();
    expect(shown()).toBe('MCP App context:\npicked B');
    await act(async () => button('Cancel').click());
    expect(mcpUiUpdateModelContext).not.toHaveBeenCalled();

    // An update while the dialog is up does not change what Add adds.
    await review();
    await update(2, 'something else');
    expect(shown()).toBe('MCP App context:\npicked B');
    await act(async () => void vi.advanceTimersByTime(ARM_MS));
    await act(async () => button('Add').click());
    expect(mcpUiUpdateModelContext.mock.calls).toEqual([['chat-1', 'MCP App context:\npicked B']]);
    // The newer text is offered again rather than shown as added.
    expect(offer().querySelector('button')).not.toBeNull();

    refuse = true;
    await review();
    await act(async () => void vi.advanceTimersByTime(ARM_MS));
    await act(async () => button('Add').click());
    expect(offer().textContent).toContain('Couldn\u2019t add it');
    refuse = false;
    await review();
    await act(async () => void vi.advanceTimersByTime(ARM_MS));
    await act(async () => button('Add').click());
    expect(offer().textContent).toBe('Context added to the next turn.');
  });
});
