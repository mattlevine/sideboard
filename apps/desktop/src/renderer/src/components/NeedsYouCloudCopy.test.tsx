// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { MacCloudStatus } from '@sideboard-ai/core';
import { cloudNeedsYou } from '../lib/cloud-status';
import { MIRROR_NOTICE } from './CloudMirror';
import { NeedsYouCloudCopy } from './NeedsYouCloudCopy';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

const view = { on: false, stopping: false, firstSent: [], envFiles: [], chats: 0, syncedAt: null, error: null, projects: [{ path: '/repos/app', name: 'app', kept: false, github: true, reached: false }] };
const status = (askToCopy: boolean) => ({ askToCopy, view: { kind: 'none' } }) as unknown as MacCloudStatus;

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const mount = async (ask: boolean) => {
  const setCloudMirror = vi.fn(async () => view);
  (window as unknown as { sideboard: unknown }).sideboard = { getCloudMirror: async () => view, setCloudMirror };
  await act(async () => root.render(createElement(NeedsYouCloudCopy, { status: status(ask) })));
  const button = (text: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === text)!;
  return { setCloudMirror, button };
};

describe('Needs you: the cloud can’t take over yet', () => {
  it('counts as needing the person, says what goes, and starts copying only on the button', async () => {
    expect(cloudNeedsYou(status(true))).toBe(true);
    const t = await mount(true);
    expect(container.textContent).toContain('Your cloud can’t take over yet');
    expect(container.textContent).toContain(MIRROR_NOTICE);
    expect(container.textContent).toContain('if your GitHub App reaches them: app.');
    expect(t.setCloudMirror).not.toHaveBeenCalled();
    await act(async () => t.button('Start copying').click());
    expect(t.setCloudMirror).toHaveBeenCalledWith({ start: true });
    expect(container.textContent).toBe('');
  });

  it('takes Not now for an answer', async () => {
    const t = await mount(true);
    await act(async () => t.button('Not now').click());
    expect(t.setCloudMirror).toHaveBeenCalledWith({ stop: true });
    expect(container.textContent).toBe('');
  });

  it('is not there once answered', async () => {
    expect(cloudNeedsYou(status(false))).toBe(false);
    await mount(false);
    expect(container.textContent).toBe('');
  });
});
