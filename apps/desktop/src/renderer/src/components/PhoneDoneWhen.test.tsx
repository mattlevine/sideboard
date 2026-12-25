// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { canAnswerInline } from '../../../../../mobile/phone-display';
import { PhoneListNeedsYou } from '../../../../../mobile/phone-prompts';

// The phone's Needs you row for an unmet Done-when, rendered with React Native's primitives as DOM nodes.
// The phone app has no test runner of its own, so this lives beside the desktop row's test.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The row's other bodies pull in the markdown renderer; a Done-when row draws neither.
vi.mock('../../../../../mobile/phone-ask-form', () => ({ PhoneAskForm: () => null }));
vi.mock('../../../../../mobile/phone-decision', () => ({ DecisionFields: () => null }));
vi.mock('../../../../../mobile/node_modules/react-native', async () => {
  const { createElement: el } = await import('react');
  type Props = { children?: unknown; onPress?: () => void; accessibilityLabel?: string };
  const box = (tag: string) => (props: Props) => el(tag, null, props.children as never);
  return {
    View: box('div'),
    Text: box('span'),
    TextInput: box('input'),
    ScrollView: box('div'),
    Pressable: (props: Props) => el('button', { onClick: props.onPress, 'aria-label': props.accessibilityLabel }, props.children as never),
    StyleSheet: { create: <T,>(styles: T) => styles, hairlineWidth: 1 },
    Platform: { OS: 'ios', select: (choices: Record<string, unknown>) => choices.ios ?? choices.default },
  };
});

const chat = {
  id: 'worker',
  blockedReason: 'Done-when: 2 things are still missing. Send back to fix, or accept as is?',
  doneWhen: { at: '2026-12-23T10:00:00.000Z', misses: ['No test covers the retry limit.', 'The doc is unchanged.'] },
};

let root: Root | null = null;
afterEach(() => {
  act(() => root?.unmount());
  document.body.replaceChildren();
});

describe('phone Needs you → an unmet Done-when', () => {
  it.each([
    ['Send back to fix', 'send-back'],
    ['Accept as is', 'accept'],
  ])('lists the misses and offers %s on the row', async (label, choice) => {
    const onDoneWhen = vi.fn();
    const onAnswer = vi.fn();
    const container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    await act(async () =>
      root!.render(createElement(PhoneListNeedsYou, { chat, onAnswer, onDecide: vi.fn(), onDoneWhen })),
    );
    expect(canAnswerInline(chat)).toBe(true);
    expect(container.textContent).toContain('No test covers the retry limit.');
    expect(container.textContent).toContain('The doc is unchanged.');
    expect([...container.querySelectorAll('button')].map((b) => b.getAttribute('aria-label'))).toEqual(['Accept as is', 'Send back to fix']);
    await act(async () => container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!.click());
    expect(onDoneWhen).toHaveBeenCalledWith('worker', choice, chat.doneWhen.at);
    expect(onAnswer).not.toHaveBeenCalled(); // no prompt: the Mac decides what the answer does
  });
});

describe('phone Needs you → a permission', () => {
  it('shows the whole detail, command first, above Allow and Deny', async () => {
    const command = Array.from({ length: 8 }, (_, i) => `echo step-${i}`).join('\n');
    const detail = `${command}\n\nIt uses syntax Sideboard cannot check.`;
    const container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    await act(async () =>
      root!.render(
        createElement(PhoneListNeedsYou, {
          chat: { id: 'worker', permission: { id: 'p1', title: 'Allow Bash?', detail, allowSession: false } },
          onAnswer: vi.fn(),
          onDecide: vi.fn(),
        }),
      ),
    );
    const text = container.textContent!;
    expect(text).toContain(detail);
    expect(text.indexOf('echo step-0')).toBeLessThan(text.indexOf('It uses syntax'));
    expect(text.indexOf(detail)).toBeLessThan(text.indexOf('Allow', text.indexOf(detail)));
  });
});
