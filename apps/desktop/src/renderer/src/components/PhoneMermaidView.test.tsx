// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { MermaidView } from '../../../../../mobile/mermaid-view';

// The phone app has no test runner of its own, so this lives beside the other phone tests.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Request = { url: string; navigationType?: string };
const seen = vi.hoisted(() => ({
  openURL: vi.fn(async (_url: string) => {}),
  web: null as null | {
    onShouldStartLoadWithRequest: (request: Request) => boolean;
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
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
  seen.openURL.mockClear();
});

async function webViewProps() {
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root!.render(createElement(MermaidView, { chart: 'flowchart TD\n  A --> B' })));
  return seen.web!;
}

describe('phone diagram view', () => {
  it('loads its own page', async () => {
    const web = await webViewProps();
    expect(web.onShouldStartLoadWithRequest({ url: 'about:blank' })).toBe(true);
    expect(web.onShouldStartLoadWithRequest({ url: `${web.source.baseUrl}/`, navigationType: 'other' })).toBe(true);
    expect(web.source.html).toContain("securityLevel: 'strict'");
    // Keep with the desktop's mermaid: older releases carry published XSS advisories.
    expect(web.source.html).toContain('/npm/mermaid@11.17.2/');
    expect(web.setSupportMultipleWindows).toBe(false);
    expect(seen.openURL).not.toHaveBeenCalled();
  });

  it.each([
    ['iOS tap', 'click'],
    ['Android', undefined],
  ])('refuses to navigate and opens the link in the browser (%s)', async (_name, navigationType) => {
    const web = await webViewProps();
    expect(web.onShouldStartLoadWithRequest({ url: 'https://attacker.example/x', navigationType })).toBe(false);
    expect(seen.openURL.mock.calls).toEqual([['https://attacker.example/x']]);
  });

  it('refuses other schemes and untapped loads without opening anything', async () => {
    const web = await webViewProps();
    for (const request of [
      { url: 'tel:123', navigationType: 'click' },
      { url: 'file:///etc/passwd' },
      { url: 'sideboard://chat/1', navigationType: 'click' },
      { url: 'https://attacker.example/refresh', navigationType: 'other' },
      { url: `${web.source.baseUrl}/`, navigationType: 'click' },
    ]) {
      expect(web.onShouldStartLoadWithRequest(request), request.url).toBe(false);
    }
    expect(seen.openURL.mock.calls.map(([url]) => url)).toEqual([`${web.source.baseUrl}/`]);
  });
});
