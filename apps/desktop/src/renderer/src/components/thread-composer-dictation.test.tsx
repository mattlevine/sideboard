// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { ThreadPanel } from './ThreadPanel';

// Sending while dictating sends what was said. The dictation hook is real; the
// microphone and the speech helper behind `window.sideboard` are fakes. This is
// about when the composer renders, so no act() (it holds renders back): only the
// timeouts are faked, and React renders on its own schedule.

/** The hook holds a transcript this long before it writes it to the composer. */
const HELD_MS = 80;

let helperTakesMs: number;
let say: (text: string) => void;
let sendToThread: ReturnType<typeof vi.fn>;
let container: HTMLElement;
let root: Root;

function installBridge() {
  // The hook also calls stop on mount, when there is nothing to wind down.
  let running = false;
  let stopped: Promise<void> | null = null;
  sendToThread = vi.fn(async () => {});
  const all: Record<string, unknown> = {
    sendToThread,
    askMicrophoneAccess: async () => true,
    startLiveDictation: async () => {
      running = true;
    },
    onLiveDictationTranscript: (listener: (payload: { text: string }) => void) => {
      say = (text) => listener({ text });
      return () => {};
    },
    // The hook calls this twice per stop; both wait on the one helper exit.
    stopLiveDictation: () => {
      if (!running) return Promise.resolve();
      return (stopped ??= new Promise<void>((resolve) => {
        setTimeout(() => {
          say('ship it');
          setTimeout(resolve, helperTakesMs);
        }, 20);
      }));
    },
  };
  (window as unknown as { sideboard: unknown }).sideboard = new Proxy(all, {
    get: (target, key: string) =>
      key in target ? target[key] : /^on[A-Z]/.test(key) ? () => () => {} : () => Promise.resolve(null),
  });
}

function installMicrophone() {
  const node = () => ({ connect: () => {}, disconnect: () => {} });
  vi.stubGlobal(
    'AudioContext',
    class {
      sampleRate = 48_000;
      destination = {};
      resume = async () => {};
      close = async () => {};
      createMediaStreamSource = node;
      createScriptProcessor = node;
      createMediaStreamDestination = node;
      createGain = () => ({ ...node(), gain: { value: 1 } });
      createOscillator = () => ({ ...node(), start: () => {}, stop: () => {} });
    },
  );
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [] }) },
  });
}

// A chat per test: the composer keeps each chat's unsent draft.
let chats = 0;
const chat = () => ({
  id: `t${++chats}`,
  title: 'Chat',
  repoPath: '/repo',
  worktreePath: '/repo/wt',
  branchName: 'fix-it',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  sourceType: 'branch',
  status: 'idle',
  agent: 'claude',
  messages: [],
  queue: [],
  attachments: [],
});

/** Let promises settle and React render, without moving the clock. */
async function settle() {
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
}

/** Fire every timeout due in the next `ms` in one go: no render in between. */
async function advance(ms: number) {
  vi.advanceTimersByTime(ms);
  await settle();
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  installMicrophone();
  installBridge();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  root.unmount();
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** Press the mic, then Enter, then let the helper hand over `ship it` and exit. */
async function sendWhileDictating(helperTakes: number, typed = '', presses = 1) {
  helperTakesMs = helperTakes;
  const thread = chat();
  const props = { thread, worktreeChats: [thread], onRefresh: () => {} };
  root.render(createElement(ThreadPanel, props as unknown as ComponentProps<typeof ThreadPanel>));
  await settle();
  const composer = container.querySelector<HTMLTextAreaElement>('.composer-input-row textarea')!;
  if (typed) {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer, typed);
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
  }
  const mic = container.querySelector<HTMLButtonElement>('.dictation-mic')!;
  mic.click();
  await advance(0);
  expect(mic.getAttribute('aria-pressed')).toBe('true');
  for (let i = 0; i < presses; i++) {
    composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();
  }
  await advance(20); // the helper hands over the last words
  await advance(HELD_MS);
  await advance(helperTakes);
  return { id: thread.id, composer };
}

describe('Sending a chat message while dictation is running', () => {
  // The composer is written 80 ms after the words arrive. If stop finishes
  // before React has rendered that write, the last render still has the old text.
  it.each([
    ['in the same turn as the composer gets them', HELD_MS],
    ['well before the helper exits', 400],
  ])('sends the last words when they arrive %s', async (_label, takes) => {
    const { id, composer } = await sendWhileDictating(takes);

    expect(sendToThread.mock.calls).toEqual([[id, 'ship it']]);
    expect(composer.value).toBe('');
  });

  it('sends them after what was already typed', async () => {
    const { id, composer } = await sendWhileDictating(HELD_MS, 'Please');

    expect(sendToThread.mock.calls).toEqual([[id, 'Please ship it']]);
    expect(composer.value).toBe('');
  });

  it('sends one message when Enter is pressed twice', async () => {
    const { id, composer } = await sendWhileDictating(400, 'Please', 2);

    expect(sendToThread.mock.calls).toEqual([[id, 'Please ship it']]);
    expect(composer.value).toBe('');
  });

  it('sends the next message after a dictated one', async () => {
    const { id, composer } = await sendWhileDictating(400);
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer, 'thanks');
    composer.dispatchEvent(new Event('input', { bubbles: true }));
    await settle();
    composer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await settle();

    expect(sendToThread.mock.calls).toEqual([
      [id, 'ship it'],
      [id, 'thanks'],
    ]);
  });
});
