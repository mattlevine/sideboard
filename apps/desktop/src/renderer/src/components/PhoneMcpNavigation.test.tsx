// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { deliverPhoneMcpUi, PhoneMcpApps } from '../../../../../mobile/phone-mcp-app';
import { PHONE_MCP_SHELL_BASE_URL } from '../../../../../mobile/phone-mcp-shell';

// The phone app has no test runner of its own, so this lives beside the other phone tests.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const seen = vi.hoisted(() => ({
  openURL: vi.fn(async (_url: string) => {}),
  web: null as null | {
    onShouldStartLoadWithRequest: (request: { url: string; navigationType?: string }) => boolean;
    originWhitelist: string[];
    setSupportMultipleWindows: boolean;
    source: { html: string; baseUrl: string };
  },
}));

// The phone pins its own React; its hooks must use the copy react-dom renders with.
vi.mock('../../../../../mobile/node_modules/react', () => vi.importActual('react'));
vi.mock('../../../../../mobile/node_modules/react-native', async () => {
  const { createElement: el } = await import('react');
  const box = (tag: string) => (props: { children?: unknown }) => el(tag, null, props.children as never);
  return {
    View: box('div'),
    Text: box('span'),
    StyleSheet: { create: <T,>(styles: T) => styles },
    Dimensions: { get: () => ({ height: 800 }) },
    Linking: { openURL: seen.openURL },
  };
});
vi.mock('../../../../../mobile/node_modules/react-native-webview', () => ({
  default: (props: NonNullable<typeof seen.web>) => {
    seen.web = props;
    return null;
  },
}));

let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
});

async function cardWebView() {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  const send = (payload: object) => {
    const { reqId } = payload as { reqId: string };
    const view = { server: 's', tool: 't', html: '<p>x</p>', csp: '', input: {}, resultText: '', isError: false };
    queueMicrotask(() => deliverPhoneMcpUi({ op: 'mcp-ui', reqId, view } as { op: string }));
  };
  await act(async () =>
    root!.render(createElement(PhoneMcpApps, { apps: [{ id: 'c1', tool: 'mcp__s__t' }], chatId: 'chat-1', send })),
  );
  return seen.web!;
}

describe("the phone card's WebView", () => {
  it('loads the shell page and the card inside it', async () => {
    const web = await cardWebView();
    expect(web.source.baseUrl).toBe(PHONE_MCP_SHELL_BASE_URL);
    for (const url of [PHONE_MCP_SHELL_BASE_URL, 'about:srcdoc', 'about:blank']) {
      expect(web.onShouldStartLoadWithRequest({ url }), url).toBe(true);
    }
    // react-native-webview opens a URL outside the list in the browser, so all must reach the check.
    expect(web.originWhitelist).toEqual(['*']);
    expect(web.setSupportMultipleWindows).toBe(false);
  });

  it('refuses every other load, and opens none of them', async () => {
    const web = await cardWebView();
    for (const url of [
      'https://example.com/',
      'http://example.com/',
      `${PHONE_MCP_SHELL_BASE_URL}?q=1`,
      `${PHONE_MCP_SHELL_BASE_URL}page`,
      'https://localhost.example.com/',
      'data:text/html,x',
      'file:///etc/hosts',
      'tel:123',
      'sideboard://chat/1',
    ]) {
      for (const navigationType of [undefined, 'click', 'other']) {
        expect(web.onShouldStartLoadWithRequest({ url, navigationType }), url).toBe(false);
      }
    }
    expect(seen.openURL).not.toHaveBeenCalled();
  });
});
