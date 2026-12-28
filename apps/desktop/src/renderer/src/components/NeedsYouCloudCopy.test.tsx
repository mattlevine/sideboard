// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { MacCloudStatus } from '@sideboard-ai/core';
import { cloudNeedsYou } from '../lib/cloud-status';
import { idleNotice, MIRROR_NOTICE } from './CloudMirror';
import { NeedsYouCloudCopy } from './NeedsYouCloudCopy';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

const view = { on: false, stopping: false, firstSent: [], envFiles: [], chats: 0, syncedAt: null, error: null, projects: [{ path: '/repos/app', name: 'app', kept: false, github: true, reached: false }] };
const status = (askToCopy: boolean | 'idle', copyingNotice = false) => ({ askToCopy, copyingNotice, view: { kind: 'none' } }) as unknown as MacCloudStatus;

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const mount = async (ask: boolean | 'idle', notice = false) => {
  const setCloudMirror = vi.fn(async () => view);
  (window as unknown as { sideboard: unknown }).sideboard = { getCloudMirror: async () => view, setCloudMirror };
  await act(async () => root.render(createElement(NeedsYouCloudCopy, { status: status(ask, notice) })));
  const button = (text: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === text)!;
  return { setCloudMirror, button };
};

describe('Needs you: the cloud can’t take over yet', () => {
  it('counts as needing the person, says what goes, and starts copying only on the button', async () => {
    expect(cloudNeedsYou(status(true))).toBe(true);
    const t = await mount(true);
    expect(container.textContent).toContain('Your cloud can’t take over yet');
    expect(container.textContent).toContain(MIRROR_NOTICE);
    expect(container.textContent).toContain(idleNotice(false));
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

describe('Needs you: copying is on, and idle workspaces were never asked about', () => {
  it('says what more would go, and takes a yes or a not now', async () => {
    expect(cloudNeedsYou(status('idle'))).toBe(true);
    const yes = await mount('idle');
    expect(container.textContent).toContain('Let your cloud start idle chats?');
    expect(container.textContent).toContain(idleNotice(true));
    expect(yes.setCloudMirror).not.toHaveBeenCalled();
    await act(async () => yes.button('Copy idle workspaces').click());
    expect(yes.setCloudMirror).toHaveBeenCalledWith({ idle: true });
    expect(container.textContent).toBe('');
  });

  it('takes Not now for an answer', async () => {
    const t = await mount('idle');
    await act(async () => t.button('Not now').click());
    expect(t.setCloudMirror).toHaveBeenCalledWith({ idle: false });
    expect(container.textContent).toBe('');
  });
});

describe('Needs you: an agent turned copying on', () => {
  it('says what goes and how to stop, until seen', async () => {
    expect(cloudNeedsYou(status(false, true))).toBe(true);
    const t = await mount(false, true);
    expect(container.textContent).toContain('Your chats are now copied to your cloud');
    expect(container.textContent).toContain('press Stop and delete the copy');
    expect(container.textContent).toContain(MIRROR_NOTICE);
    await act(async () => t.button('OK').click());
    expect(t.setCloudMirror).toHaveBeenCalledWith({ noticed: true });
    expect(container.textContent).toBe('');
  });

  it('keeps its project list current', async () => {
    vi.useFakeTimers();
    try {
      let reached: string[] = [];
      const getCloudMirror = async () => ({ ...view, on: true, projects: ['app', 'web'].map((name) => ({ path: `/repos/${name}`, name, kept: false, github: true, reached: reached.includes(name) })) });
      (window as unknown as { sideboard: unknown }).sideboard = { getCloudMirror, setCloudMirror: vi.fn() };
      const show = () => act(async () => root.render(createElement(NeedsYouCloudCopy, { status: status(false, true) })));
      await show();
      expect(container.textContent).toContain('No project is being copied yet.');
      reached = ['app'];
      await show(); // a status push
      expect(container.textContent).toContain('Copied to your cloud: app.');
      reached = ['app', 'web'];
      await act(async () => void (await vi.advanceTimersByTimeAsync(5000))); // a pass, which pushes nothing
      expect(container.textContent).toContain('Copied to your cloud: app, web.');
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops copying from the notice', async () => {
    const t = await mount(false, true);
    await act(async () => t.button('Stop and delete the copy').click());
    expect(t.setCloudMirror).toHaveBeenCalledWith({ stop: true });
    expect(container.textContent).toBe('');
  });
});
