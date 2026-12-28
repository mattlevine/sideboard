// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { usePendingAdd, usePhoneCreateAway } from '../../../../../mobile/phone-create-hooks';
import { PhoneStartingRows } from '../../../../../mobile/phone-starting-rows';
import { PhoneAgentsScreen } from '../../../../../mobile/phone-agents';
import type { PhoneNewChat } from '../../../../../mobile/phone-cloud-new';
import type { ListProject } from '../../../../../mobile/phone-one-list';

// The phone app has no test runner of its own, so this lives beside the other phone tests.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const cloud = vi.hoisted(() => ({
  startCloudChat: vi.fn(async () => ({ chatId: 'c' })),
  cancelCloudNewChat: vi.fn(async () => {}),
  dismissCloudNewChat: vi.fn(async () => {}),
}));

// The phone pins its own React; its hooks must use the copy react-dom renders with.
vi.mock('../../../../../mobile/node_modules/react', () => vi.importActual('react'));
vi.mock('../../../../../mobile/node_modules/react-native', async () => {
  const { createElement: el } = await import('react');
  const box = (tag: string) => (props: { children?: unknown; onPress?: () => void; numberOfLines?: number; selectable?: boolean }) =>
    el(tag, { onClick: props.onPress, 'data-lines': props.numberOfLines, 'data-selectable': props.selectable || undefined }, props.children as never);
  return { View: box('div'), Text: box('span'), Pressable: box('button'), ScrollView: box('section'), SafeAreaView: box('main'), TextInput: () => null, StyleSheet: { create: <T,>(styles: T) => styles } };
});
vi.mock('../../../../../mobile/node_modules/expo-status-bar', () => ({ StatusBar: () => null }));
vi.mock('../../../../../mobile/phone-cloud', () => cloud);
vi.mock('../../../../../mobile/styles', () => ({ styles: {}, palette: {} }));
vi.mock('../../../../../mobile/chat-ui', () => ({ CreateChatSheet: () => null }));
vi.mock('../../../../../mobile/sidebar-icons', () => ({ FilterGlyph: () => null, ProjectGlyph: () => null, WorktreeStatusIcon: () => null, worktreeStatusKind: () => 'idle' }));
vi.mock('../../../../../mobile/phone-chrome', () => ({ AddButton: () => null, BrandMark: () => null, ChatRow: () => null, PrBadge: () => null }));
vi.mock('../../../../../mobile/phone-tag-chip', () => ({ TagChip: () => null }));
vi.mock('../../../../../mobile/phone-prompts', () => ({ PhoneReviewPrRow: () => null }));
vi.mock('../../../../../mobile/phone-cloud-asks-view', () => ({ usePhoneCloudAskCount: () => 0 }));

let root: Root | undefined;
let host: HTMLDivElement | undefined;
const render = (node: ReactNode) => {
  if (!root) {
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  }
  act(() => root!.render(node));
};
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  vi.useRealTimers();
  vi.clearAllMocks();
});

const project = (extra: Partial<ListProject>): ListProject => ({ id: 'p', name: 'app', path: '', worktrees: [], ...extra });

describe('the create sheet when the Mac goes', () => {
  const stop = vi.fn();
  function Sheet({ offline, listening }: { offline: boolean; listening: boolean }) {
    usePhoneCreateAway({
      mode: { kind: 'project', repoPath: '/me/app', projectId: 'p', name: 'app' },
      view: { offline, projects: [offline ? project({ add: 'away' }) : project({ path: '/me/app' })] },
      relayUrl: 'r',
      sessionTokens: [],
      hasSources: true,
      requestSources: () => {},
      listening,
      stopDictating: stop,
      close: () => {},
      report: () => {},
    });
    return null;
  }

  it('stops dictating, since the mic is hidden from then on', () => {
    render(createElement(Sheet, { offline: false, listening: true }));
    expect(stop).not.toHaveBeenCalled();
    render(createElement(Sheet, { offline: true, listening: true }));
    expect(stop).toHaveBeenCalledTimes(1);
    // A recording that was still starting when the Mac went is stopped as it begins.
    render(createElement(Sheet, { offline: true, listening: false }));
    render(createElement(Sheet, { offline: true, listening: true }));
    expect(stop).toHaveBeenCalledTimes(2);
  });
});

describe('the + that waits on the Mac', () => {
  it('stops after two minutes, or when the link drops, and says to look first', () => {
    vi.useFakeTimers();
    const said = vi.fn();
    let add!: ReturnType<typeof usePendingAdd>;
    function Plus() {
      add = usePendingAdd(said);
      return null;
    }
    render(createElement(Plus));
    act(() => add[1]('orchestration'));
    act(() => void vi.advanceTimersByTime(2 * 60_000));
    expect(add[0]).toBeNull();
    expect(said).toHaveBeenCalledWith(expect.stringContaining('Look in the list'));
    act(() => add[1]('orchestration'));
    act(() => add[2]());
    expect([add[0], said.mock.calls.length]).toEqual([null, 2]);
    act(() => add[2]()); // nothing waiting: nothing said
    expect(said).toHaveBeenCalledTimes(2);
  });
});

describe('a row still starting', () => {
  const chat = { chatId: 'c', text: 'fix it', at: Date.now() } as PhoneNewChat;
  const tap = () => act(() => host!.querySelector('button')!.click());

  it('shows all of a long request, to read and copy, before it can be lost', () => {
    const text = 'Add a gift-card field at checkout\nand keep the total right';
    const title = () => [...host!.querySelectorAll('span')].find((s) => s.textContent === text)!;
    const button = (label: string) => [...host!.querySelectorAll('button')].find((b) => b.textContent === label)!;
    render(createElement(PhoneStartingRows, { chats: [{ ...chat, text, failed: 'your Mac is on' }] }));
    expect([title().dataset.lines, title().dataset.selectable]).toEqual(['1', undefined]);
    act(() => button('Show all').click());
    expect([title().dataset.lines, title().dataset.selectable]).toEqual([undefined, 'true']);
    expect(cloud.dismissCloudNewChat).not.toHaveBeenCalled();
    act(() => button('Show less').click());
    expect(title().dataset.lines).toBe('1');
    // A short one fits its line: nothing to open.
    render(createElement(PhoneStartingRows, { chats: [{ ...chat, chatId: 'short' }] }));
    expect(button('Show all')).toBeUndefined();
  });

  it('can be cancelled while it waits, and dismissed once it has failed', () => {
    render(createElement(PhoneStartingRows, { chats: [chat] }));
    expect(host!.querySelector('button')!.textContent).toBe('Cancel');
    tap();
    expect(cloud.cancelCloudNewChat).toHaveBeenCalledWith('c');
    render(createElement(PhoneStartingRows, { chats: [{ ...chat, failed: 'your Mac is on' }] }));
    expect(host!.querySelector('button')!.textContent).toBe('Dismiss');
    tap();
    expect(cloud.dismissCloudNewChat).toHaveBeenCalledWith('c');
  });
});

describe('the list with the Mac on but not connected', () => {
  it('says why under each project that lost its +, not only under Orchestration', () => {
    const nothing = () => {};
    function List() {
      const [query] = useState('');
      return createElement(PhoneAgentsScreen, {
        ...({ deviceLabel: 'Mac', error: null, orchestration: [], needsYou: [], reviews: [], tagChoices: [], tagFilters: [], reviewsReady: true, create: null, query, onQuery: nothing } as unknown as Parameters<typeof PhoneAgentsScreen>[0]),
        offline: true,
        showOrchestration: false,
        projects: [project({ id: 'a', name: 'app', add: 'mac-on' }), project({ id: 'b', name: 'kept', add: 'needs-mac' }), project({ id: 'c', name: 'web', add: 'mac-on' })],
      });
    }
    render(createElement(List));
    const text = host!.textContent!;
    expect(text.split('Your Mac is on. Connect to it to add here.')).toHaveLength(3);
    expect(text).toMatch(/appYour Mac is on[^]*keptNeeds your Mac[^]*webYour Mac is on/);
  });
});

describe('the list with a cloud host from an older release', () => {
  it('says to upgrade it: deploy does not change the code of a host that exists', () => {
    const nothing = () => {};
    function List() {
      const [query] = useState('');
      return createElement(PhoneAgentsScreen, {
        ...({ deviceLabel: 'Mac', error: null, orchestration: [], needsYou: [], reviews: [], tagChoices: [], tagFilters: [], reviewsReady: true, create: null, query, onQuery: nothing } as unknown as Parameters<typeof PhoneAgentsScreen>[0]),
        offline: true,
        showOrchestration: false,
        cloud: { orchestration: [], starting: [], oldHost: true },
        projects: [project({ id: 'a', name: 'app', add: 'needs-mac' })],
      });
    }
    render(createElement(List));
    expect(host!.textContent).toContain('run sideboard cloud upgrade on your Mac.');
  });
});
