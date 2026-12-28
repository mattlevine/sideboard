// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { CreateModal } from './CreateModal';

// Every successful create ends the dialog: it closes, or with Create more on it
// stays with an empty composer. A cloud create once did neither (spinner, then
// an empty dialog), and New workspace no longer asks where a workspace lives.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// The picker loads branches, PRs and issues; here it only hands back each kind of source.
vi.mock('./CreateFromPicker', () => ({
  CreateFromPicker: (props: { open: boolean; onSelect: (sel: unknown) => void; onClose: () => void }) =>
    props.open
      ? createElement(
          'div',
          null,
          [
            { kind: 'branch', ref: 'fix-it' },
            { kind: 'pr', ref: '12', title: 'Fix it', headRefName: 'fix-it', isCrossRepository: false },
            { kind: 'ticket', ref: 'ENG-1', title: 'Broken' },
          ].map((sel) =>
            createElement(
              'button',
              { key: sel.kind, 'data-source': sel.kind, onClick: () => { props.onSelect(sel); props.onClose(); } },
              sel.kind,
            ),
          ),
        )
      : null,
}));

// The mic is a fake: `speech.stop` is what a running dictation does when Create stops it.
type Composer = { setValue: (next: string) => void };
const speech = vi.hoisted(() => ({
  stop: async (_composer: { setValue: (next: string) => void }): Promise<string | undefined> => undefined,
}));
vi.mock('../lib/use-speech-dictation', () => ({
  useSpeechDictation: (composer: Composer) => ({
    listening: false,
    supported: true,
    error: null,
    clearError: () => {},
    start: () => {},
    stop: () => speech.stop(composer),
  }),
}));

const THREAD = { id: 't1', title: 'New', repoPath: '/repo', sourceType: 'branch', messages: [], queue: [] };

let container: HTMLElement;
let root: Root;
let bridge: ReturnType<typeof makeBridge>;

/** A Mac with an approved cloud host, which used to add Where to the ··· menu. */
function makeBridge() {
  const made = {
    createThread: vi.fn(async (_input: unknown) => THREAD),
    startOrchestration: vi.fn(async (_input: unknown) => THREAD),
    createCloudWorkspace: vi.fn(async () => ({ ok: true, workspaceId: 'w1' })),
  };
  const all: Record<string, unknown> = {
    ...made,
    getAppSettings: async () => ({ advanced: { cowboyMode: true }, integrations: {}, agents: {}, env: {} }),
    detectAgents: async () => [{ agent: 'claude', installed: true, authenticated: true }],
    listWorkspaces: async () => [{ path: '/repo', name: 'app' }],
    listSkillsForRepo: async () => [],
    getCloudStack: async () => ({ approved: true }),
  };
  (window as unknown as { sideboard: unknown }).sideboard = new Proxy(all, {
    get: (target, key: string) => (key in target ? target[key] : /^on[A-Z]/.test(key) ? () => () => {} : () => Promise.resolve(null)),
  });
  return made;
}

async function settle() {
  for (let i = 0; i < 12; i++) await act(async () => await Promise.resolve());
}

async function open(props: Partial<ComponentProps<typeof CreateModal>> = {}) {
  const calls = { onClose: vi.fn(), onCreated: vi.fn(), onCreateStart: vi.fn(), onCreateFailed: vi.fn() };
  act(() => root.render(createElement(CreateModal, { ...calls, ...props })));
  await settle();
  return calls;
}

const byText = (text: string) => [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim().replace(/^✓ /, '') === text);
const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => (el as HTMLElement).click());
  await settle();
};
const openMore = () => click(document.body.querySelector('button[aria-label="More options"]'));
const composer = () => document.body.querySelector<HTMLTextAreaElement>('.create-composer-input')!;

async function type(text: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(composer(), text);
    composer().dispatchEvent(new Event('input', { bubbles: true }));
  });
}

const submit = () => click(document.body.querySelector('.create-submit-btn'));

const remount = () => {
  act(() => root.unmount());
  root = createRoot(container);
  bridge = makeBridge();
};

beforeEach(() => {
  bridge = makeBridge();
  speech.stop = async () => undefined;
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
});

describe('New workspace closes after a create', () => {
  it('closes and creates once, whatever is chosen in the ··· menu', async () => {
    await open();
    await openMore();
    const menu = byText('Orchestration')!.parentElement!;
    const choices = [...menu.querySelectorAll('button')].map((b) => b.textContent!.trim().replace(/^✓ /, '')).filter((c) => c !== 'Add project…');
    expect(choices).toContain('New workspace');
    for (const choice of choices) {
      remount();
      const calls = await open();
      await openMore();
      await click(byText(choice));
      await type('fix the thing');
      await submit();
      expect(calls.onClose, choice).toHaveBeenCalledTimes(1);
      expect(calls.onCreated, choice).toHaveBeenCalledTimes(1);
    }
  });

  it.each(['branch', 'pr', 'ticket'])('closes after a create from a %s', async (source) => {
    const calls = await open();
    await click(document.body.querySelector('.create-from-trigger'));
    await click(document.body.querySelector(`[data-source="${source}"]`));
    await submit();
    expect(bridge.createThread).toHaveBeenCalledWith(expect.objectContaining({ sourceType: source, repoPath: '/repo' }));
    expect(calls.onClose).toHaveBeenCalledTimes(1);
    expect(calls.onCreated).toHaveBeenCalledTimes(1);
  });

  it('closes the create-orchestrator dialog', async () => {
    const calls = await open({ initialMode: 'orchestration', newOrchestrator: true });
    await type('ship it');
    await submit();
    expect(bridge.startOrchestration).toHaveBeenCalledWith(expect.objectContaining({ goal: 'ship it', newOrchestrator: true }));
    expect(calls.onClose).toHaveBeenCalledTimes(1);
  });

  it('closes before a create that fails, and reports why', async () => {
    bridge.createThread.mockRejectedValueOnce(new Error('no such branch'));
    const calls = await open();
    await submit();
    expect(calls.onClose).toHaveBeenCalledTimes(1);
    expect(calls.onCreateFailed).toHaveBeenCalledWith('no such branch');
  });

  it.each([
    ['New workspace', {}],
    ['the create-orchestrator dialog', { initialMode: 'orchestration' as const, newOrchestrator: true }],
  ])('keeps %s open with Create more, with an empty composer and no spinner', async (_name, props) => {
    const calls = await open(props);
    await click(document.body.querySelector('[role="switch"]'));
    await type('fix the thing');
    await submit();
    expect(calls.onClose).not.toHaveBeenCalled();
    expect(calls.onCreated).toHaveBeenCalledWith(THREAD, expect.objectContaining({ stayOpen: true }));
    expect(composer().value).toBe('');
    expect(document.body.querySelector('.create-processing')).toBeNull();
  });
});

describe('New workspace never asks where the workspace lives', () => {
  it('creates on this Mac with a cloud host approved', async () => {
    await open();
    await openMore();
    expect(document.body.textContent).not.toContain('Where');
    expect(byText('Cloud')).toBeUndefined();
    expect(byText('This Mac')).toBeUndefined();
    await click(byText('New workspace'));
    await type('fix the thing');
    await submit();
    expect(bridge.createThread).toHaveBeenCalledWith(expect.objectContaining({ repoPath: '/repo', prompt: 'fix the thing' }));
    expect(bridge.createCloudWorkspace).not.toHaveBeenCalled();
  });
});

describe('Create while dictation is running', () => {
  /** The last words arrive as dictation stops, after Create was pressed. */
  const finalWords = (text: string, { resolves = true } = {}) => {
    speech.stop = async (composer) => {
      composer.setValue(text);
      return resolves ? text : undefined;
    };
  };

  it.each([
    ['stop hands back the final text', true],
    // Live dictation can write the last words to the composer and resolve with nothing.
    ['the final text only reaches the composer', false],
  ])('sends the dictated words as the first prompt when %s', async (_label, resolves) => {
    const calls = await open();
    finalWords('fix the login bug', { resolves });
    await submit();

    expect(bridge.createThread.mock.calls[0]![0]).toMatchObject({ prompt: 'fix the login bug' });
    expect(calls.onCreated).toHaveBeenCalledWith(THREAD, { hasPrompt: true });
  });

  it('sends the dictated words as the orchestration goal', async () => {
    await open({ initialMode: 'orchestration', newOrchestrator: true });
    await type('ship');
    finalWords('ship the release');
    await submit();

    expect(bridge.startOrchestration.mock.calls[0]![0]).toMatchObject({ goal: 'ship the release' });
  });

  /** Stop that is still waiting on the speech helper, shared by every caller. */
  const slowStop = (text: string) => {
    let finish = () => {};
    const stopping = new Promise<void>((resolve) => (finish = resolve));
    speech.stop = async (composer) => {
      await stopping;
      composer.setValue(text);
      return text;
    };
    return async () => {
      finish();
      await settle();
    };
  };

  it('creates one workspace when Create is pressed twice', async () => {
    await open();
    const finish = slowStop('fix the login bug');
    await submit();
    await submit();
    await finish();

    expect(bridge.createThread).toHaveBeenCalledTimes(1);
  });

  it('creates nothing when the dialog is closed while dictation stops', async () => {
    const calls = await open();
    const finish = slowStop('fix the login bug');
    await submit();
    act(() => root.unmount());
    root = createRoot(container);
    await finish();

    expect(bridge.createThread).not.toHaveBeenCalled();
    expect(calls.onCreateStart).not.toHaveBeenCalled();
  });
});
