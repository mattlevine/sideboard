// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AutomationEditor } from './AutomationEditor';
import { SchedulesSettings } from './SchedulesSettings';
import { emptyForm, type FormState } from './automation-form';

// Saving while dictating sends what was said. The dictation hook is real; the
// microphone and the speech helper behind `window.sideboard` are fakes.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

/** What the speech helper does once it is told to stop. */
let helperOnStop: { text: string; thenTakesMs: number };
let say: (text: string) => void;
let createSchedule: ReturnType<typeof vi.fn>;
let container: HTMLElement;
let root: Root;

function installBridge() {
  // The hook also calls stop on mount, when there is nothing to wind down.
  let running = false;
  let stopped: Promise<void> | null = null;
  createSchedule = vi.fn(async () => {});
  const all: Record<string, unknown> = {
    createSchedule,
    listSchedules: async () => [],
    getThreads: async () => [],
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
          say(helperOnStop.text);
          setTimeout(resolve, helperOnStop.thenTakesMs);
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

const wait = (ms: number) => act(async () => await vi.advanceTimersByTimeAsync(ms));

async function open(initialPrompt = '') {
  const calls = { onSave: vi.fn(async (_prompt: string) => {}), onError: vi.fn() };
  function Harness() {
    const [form, setForm] = useState<FormState>({ ...emptyForm(), prompt: initialPrompt });
    return createElement(AutomationEditor, {
      ...calls,
      form,
      setForm,
      busy: false,
      editingId: null,
      threads: [],
      onCancel: () => {},
    });
  }
  act(() => root.render(createElement(Harness)));
  await wait(0);
  return calls;
}

async function click(el: Element | null | undefined) {
  expect(el).toBeTruthy();
  await act(async () => (el as HTMLElement).click());
}

/** Turn the mic on, press Create, and let dictation finish stopping. */
async function createWhileDictating() {
  await click(container.querySelector('.dictation-mic'));
  await wait(50);
  expect(container.querySelector('.dictation-mic')?.getAttribute('aria-pressed')).toBe('true');
  await click([...container.querySelectorAll('button')].find((b) => b.textContent === 'Create'));
  await wait(1_000);
}

beforeEach(() => {
  vi.useFakeTimers();
  installMicrophone();
  installBridge();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Saving an automation while dictation is running', () => {
  // A transcript reaches the composer 80 ms after it arrives. When the helper is
  // still busy by then, stop resolves with nothing.
  it.each([
    ['as the helper exits', 0],
    ['well before the helper exits', 400],
  ])('saves the last words when they arrive %s', async (_label, thenTakesMs) => {
    helperOnStop = { text: 'triage new issues', thenTakesMs };
    const calls = await open();
    await createWhileDictating();

    expect(calls.onError).not.toHaveBeenCalled();
    expect(calls.onSave.mock.calls).toEqual([['triage new issues']]);
  });

  it('keeps the dictated words after what was already typed', async () => {
    helperOnStop = { text: 'and label them', thenTakesMs: 400 };
    const calls = await open('Triage new issues');
    await createWhileDictating();

    expect(calls.onSave.mock.calls).toEqual([['Triage new issues and label them']]);
  });
});

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((b) => b.textContent === label);

/** The editor in its real dialog, with a typed prompt and the mic on. */
async function dictateIntoNewAutomation(typed = 'Triage new issues') {
  helperOnStop = { text: 'and label them', thenTakesMs: 400 };
  act(() => root.render(createElement(SchedulesSettings)));
  await wait(0);
  await click(button('New automation'));
  await wait(0);
  const prompt = container.querySelector<HTMLTextAreaElement>('.automations-editor textarea')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(prompt, typed);
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await click(container.querySelector('.dictation-mic'));
  await wait(50);
  expect(container.querySelector('.dictation-mic')?.getAttribute('aria-pressed')).toBe('true');
}

const cancels: Array<[string, () => Promise<void>]> = [
  ['Cancel', () => click(button('Cancel'))],
  [
    'Escape',
    async () => {
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
      });
    },
  ],
  ['a click outside', () => click(container.querySelector('.modal-backdrop'))],
];

describe('While Create waits for dictation to stop', () => {
  it('creates one automation when Create is pressed twice', async () => {
    await dictateIntoNewAutomation();
    await click(button('Create'));
    await wait(5);
    await click(button('Create'));
    await wait(1_000);

    expect(createSchedule.mock.calls).toEqual([
      [expect.objectContaining({ prompt: 'Triage new issues and label them' })],
    ]);
  });

  it('lets Create be pressed again after a save that failed', async () => {
    await dictateIntoNewAutomation();
    createSchedule.mockRejectedValueOnce(new Error('disk full'));
    await click(button('Create'));
    await wait(1_000);
    await click(button('Create'));
    await wait(1_000);

    expect(createSchedule).toHaveBeenCalledTimes(2);
  });

  describe.each(cancels)('closing the editor with %s', (_label, cancel) => {
    // Before the last words arrive, and after them with the helper still busy.
    it.each([5, 200])('saves nothing %d ms after Create', async (ms) => {
      await dictateIntoNewAutomation();
      await click(button('Create'));
      await wait(ms);
      await cancel();
      expect(container.querySelector('.automations-editor')).toBeNull();
      await wait(1_000);

      expect(createSchedule).not.toHaveBeenCalled();
    });
  });

  it('shows no prompt error after the editor is cancelled', async () => {
    await dictateIntoNewAutomation('');
    await click(button('Create'));
    await wait(5);
    await click(button('Cancel'));
    await wait(1_000);

    expect(createSchedule).not.toHaveBeenCalled();
    expect(container.querySelector('.settings-error')).toBeNull();
  });
});
