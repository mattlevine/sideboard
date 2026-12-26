// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, Fragment, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ARM_MS } from '@sideboard/mcp-ui';
import { onPhoneMcpGuest } from '../../../../../mobile/phone-mcp-app';
import { PhoneCardContextOffer, PhoneFrameConfirm, type CardContext } from '../../../../../mobile/phone-frame-confirm';

// The phone app has no test runner of its own, so this lives beside the other phone tests.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const seen = vi.hoisted(() => ({ openURL: vi.fn(async (_url: string) => {}) }));

// The phone pins its own React; its hooks must use the copy react-dom renders with.
vi.mock('../../../../../mobile/node_modules/react', () => vi.importActual('react'));
vi.mock('../../../../../mobile/node_modules/react-native', async () => {
  const { createElement: el } = await import('react');
  type Props = { children?: unknown; disabled?: boolean; onPress?: () => void; onTouchStart?: () => void };
  const box = (tag: string) => (props: Props) =>
    el(tag, { onTouchStart: props.onTouchStart }, props.children as never);
  return {
    View: box('div'),
    Text: box('span'),
    ScrollView: box('section'),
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
  vi.useRealTimers();
});

const button = (name: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === name) as HTMLButtonElement;

async function card(add = vi.fn(async (_text: string) => {})) {
  const owner = { key: 'secret' };
  const replies: Record<string, unknown>[] = [];
  const send = vi.fn();
  let offer: (context: (prev: CardContext | null) => CardContext) => void = () => {};
  // The card's own two pieces, as `PhoneMcpApp` renders them.
  function Card() {
    const [context, setContext] = useState<CardContext | null>(null);
    offer = setContext;
    return createElement(
      Fragment,
      null,
      createElement(PhoneCardContextOffer, { source: owner, from: 'The app card', context, add }),
      createElement(PhoneFrameConfirm, { source: owner }),
    );
  }
  const ctx = {
    owner,
    tool: 'mcp__s__t',
    chatId: 'chat-1',
    send,
    server: 's',
    webRef: { current: { postMessage: (raw: string) => replies.push(JSON.parse(raw)) } as never },
    setHeight: () => {},
    offerContext: (text: string) => offer((prev) => ({ text, revision: (prev?.revision ?? 0) + 1 })),
  };
  root = createRoot(document.body.appendChild(document.createElement('div')));
  await act(async () => root!.render(createElement(Card)));
  vi.useFakeTimers();
  const guest = async (message: object) => {
    await act(async () => void onPhoneMcpGuest(JSON.stringify(message), ctx));
  };
  const wait = async (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
  return { guest, wait, send, replies, add };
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
    expect(send.mock.calls).toEqual([[{ op: 'prompt', chatId: 'chat-1', text: 'run this' }]]);
  });

  it('ignores what the card posts to the app itself, past the shell', async () => {
    const { guest, send, replies } = await card();
    await guest({ kind: 'chat', id: 1, text: 'forged', tapped: true });
    await guest({ kind: 'chat', id: 2, text: 'forged', tapped: true, key: 'guess' });
    await guest({ kind: 'link', id: 3, url: 'https://example.com' });
    expect(document.querySelector('dialog')).toBeNull();
    expect([send.mock.calls, seen.openURL.mock.calls, replies]).toEqual([[], [], []]);
  });

  it('holds a card\u2019s context until the person reviews it and presses Add', async () => {
    const { guest, wait, send, replies, add } = await card();
    await guest({ kind: 'context', id: 1, text: 'unsigned', key: 'guess' });
    expect(button('Review\u2026')).toBeUndefined();

    await guest({ kind: 'context', id: 2, text: 'picked\u200b B', key: 'secret' });
    expect(replies).toEqual([{ kind: 'rpc', id: 2, result: {} }]);
    expect(document.querySelector('dialog')).toBeNull();
    expect([add.mock.calls, send.mock.calls]).toEqual([[], []]);

    await act(async () => button('Review\u2026').click());
    expect(document.querySelector('section')?.textContent).toBe('picked B');
    await act(async () => button('Cancel').click());
    expect(add).not.toHaveBeenCalled();

    await act(async () => button('Review\u2026').click());
    await guest({ kind: 'context', id: 3, text: 'something else', key: 'secret' });
    expect(document.querySelector('section')?.textContent).toBe('picked B');
    await wait(ARM_MS);
    await act(async () => button('Add').click());
    expect(add.mock.calls).toEqual([['picked B']]);
    // The newer text is offered again rather than shown as added.
    expect(button('Review\u2026')).toBeDefined();
  });

  it('says so when the Mac does not take the context, and offers it again', async () => {
    const { guest, wait } = await card(vi.fn(async () => Promise.reject(new Error('no answer'))));
    await guest({ kind: 'context', id: 1, text: 'x', key: 'secret' });
    await act(async () => button('Review\u2026').click());
    await wait(ARM_MS);
    await act(async () => button('Add').click());
    await wait(0);
    expect(document.body.textContent).toContain('Couldn\u2019t add it');
    expect(button('Review\u2026')).toBeDefined();
  });
});
