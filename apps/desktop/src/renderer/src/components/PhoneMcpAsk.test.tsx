// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ARM_MS } from '@sideboard/mcp-ui';
import { deliverPhoneMcpUi, onPhoneMcpGuest } from '../../../../../mobile/phone-mcp-app';
import { PhoneFrameConfirm } from '../../../../../mobile/phone-frame-confirm';

// The phone app has no test runner of its own, so this lives beside the other phone tests.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const seen = vi.hoisted(() => ({
  openURL: vi.fn(async (_url: string) => {}),
  /** The dialog's ScrollView, and the height of the text in it (the box shows 260). */
  scroll: null as null | { onScroll: (e: object) => void },
  contentHeight: 100,
}));

// The phone pins its own React; its hooks must use the copy react-dom renders with.
vi.mock('../../../../../mobile/node_modules/react', () => vi.importActual('react'));
vi.mock('../../../../../mobile/node_modules/react-native', async () => {
  const { createElement: el, useEffect } = await import('react');
  type Props = { children?: unknown; disabled?: boolean; onPress?: () => void; onTouchStart?: () => void };
  const box = (tag: string) => (props: Props) =>
    el(tag, { onTouchStart: props.onTouchStart }, props.children as never);
  return {
    View: box('div'),
    Text: box('span'),
    // Reports its sizes on mount, as React Native does.
    ScrollView: (props: {
      children?: unknown;
      onLayout: (e: object) => void;
      onContentSizeChange: (width: number, height: number) => void;
      onScroll: (e: object) => void;
    }) => {
      seen.scroll = props;
      useEffect(() => {
        props.onLayout({ nativeEvent: { layout: { height: Math.min(260, seen.contentHeight) } } });
        props.onContentSizeChange(300, seen.contentHeight);
      }, []);
      return el('section', null, props.children as never);
    },
    Modal: box('dialog'),
    Pressable: (props: Props) => el('button', { disabled: props.disabled, onClick: props.onPress }, props.children as never),
    StyleSheet: { create: <T,>(styles: T) => styles },
    Dimensions: { get: () => ({ height: 800 }) },
    Linking: { openURL: seen.openURL },
  };
});
vi.mock('../../../../../mobile/node_modules/react-native-webview', () => ({ default: () => null }));

let root: Root | null = null;
afterEach(async () => {
  await act(async () => root?.unmount());
  document.body.replaceChildren();
  seen.openURL.mockClear();
  seen.contentHeight = 100;
  vi.useRealTimers();
});

const button = (name: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === name) as HTMLButtonElement;

async function card() {
  const owner = { key: 'secret' };
  const replies: Record<string, unknown>[] = [];
  const send = vi.fn();
  const setNotice = vi.fn();
  const ctx = {
    owner,
    tool: 'mcp__s__t',
    chatId: 'chat-1',
    send,
    server: 's',
    webRef: { current: { postMessage: (raw: string) => replies.push(JSON.parse(raw)) } as never },
    setHeight: () => {},
    setNotice,
  };
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root!.render(createElement(PhoneFrameConfirm, { source: owner })));
  vi.useFakeTimers();
  const guest = async (message: object) => {
    await act(async () => void onPhoneMcpGuest(JSON.stringify(message), ctx));
  };
  const wait = async (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  return { guest, wait, send, replies, setNotice };
}

describe('an MCP app card on the phone', () => {
  it('opens a link only on Open, once taps have paused', async () => {
    const { guest, wait, replies } = await card();
    await guest({ kind: 'link', id: 1, url: 'https://example.com/a', key: 'secret' });
    expect(document.body.textContent).toContain('https://example.com/a');
    expect(seen.openURL).not.toHaveBeenCalled();
    for (let i = 0; i < 4; i++) {
      await wait(ARM_MS - 100);
      await act(async () => void document.querySelector('div div')!.dispatchEvent(new Event('touchstart', { bubbles: true })));
      expect(button('Open').disabled).toBe(true);
    }
    await wait(ARM_MS);
    await act(async () => button('Open').click());
    expect(seen.openURL.mock.calls).toEqual([['https://example.com/a']]);
    expect(replies).toContainEqual({ kind: 'rpc', id: 1, result: {} });
  });

  it('sends a chat message only with a tap in the card and Send', async () => {
    const { guest, wait, send, replies } = await card();
    await guest({ kind: 'chat', id: 1, text: 'no tap', tapped: false, key: 'secret' });
    expect(button('Send')).toBeUndefined();
    await guest({ kind: 'chat', id: 2, text: 'cancelled', tapped: true, key: 'secret' });
    await act(async () => button('Cancel').click());
    expect(send).not.toHaveBeenCalled();
    for (const id of [1, 2]) expect(replies).toContainEqual({ kind: 'rpc', id, error: 'Message sending denied' });

    await wait(5000);
    await guest({ kind: 'chat', id: 3, text: 'run\u200b this', tapped: true, key: 'secret' });
    expect(document.querySelector('section')?.textContent).toBe('run this');
    expect(send).not.toHaveBeenCalled();
    await wait(ARM_MS);
    await act(async () => button('Send').click());
    expect(send.mock.calls).toEqual([
      [{ op: 'mcp-ui-message', chatId: 'chat-1', reqId: expect.any(String), text: 'run this' }],
    ]);
  });

  it('tells the card and the person when the Mac does not take the message', async () => {
    const { guest, wait, send, replies, setNotice } = await card();
    send.mockImplementation((payload: { op: string; reqId: string }) => {
      deliverPhoneMcpUi({ op: payload.op, reqId: payload.reqId, error: 'Not sent.' } as never);
    });
    await guest({ kind: 'chat', id: 1, text: 'run this', tapped: true, key: 'secret' });
    await wait(ARM_MS);
    await act(async () => button('Send').click());
    expect(setNotice.mock.calls).toEqual([['Not sent.']]);
    expect(replies).toContainEqual({ kind: 'rpc', id: 1, error: 'Message sending denied' });
  });

  it('keeps Send disabled until the end of a long message has been on screen', async () => {
    seen.contentHeight = 900;
    const { guest, wait, send } = await card();
    await guest({ kind: 'chat', id: 1, text: `top${'\n\u2800\n\u3164'.repeat(40)}\nend`, tapped: true, key: 'secret' });
    // Lines that draw as blank are blank lines, and collapse.
    expect(document.querySelector('section')?.textContent).toBe('top\n\nend');
    await wait(ARM_MS);
    expect(button('Send').disabled).toBe(true);
    const scrollTo = (y: number) =>
      act(async () => seen.scroll!.onScroll({ nativeEvent: { contentOffset: { y } } }));
    await scrollTo(600);
    expect(button('Send').disabled).toBe(true);
    await scrollTo(640);
    expect(button('Send').disabled).toBe(false);
    await scrollTo(0);
    await act(async () => button('Send').click());
    expect(send).toHaveBeenCalledOnce();
  });

  it('ignores what the card posts to the app itself, past the shell', async () => {
    const { guest, send, replies } = await card();
    await guest({ kind: 'chat', id: 1, text: 'forged', tapped: true });
    await guest({ kind: 'chat', id: 2, text: 'forged', tapped: true, key: 'guess' });
    await guest({ kind: 'link', id: 3, url: 'https://example.com' });
    expect(document.querySelector('dialog')).toBeNull();
    expect([send.mock.calls, seen.openURL.mock.calls, replies]).toEqual([[], [], []]);
  });
});
