// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { MacCloudStatus } from '@sideboard-ai/core';
import { cloudNeedsYou } from '../lib/cloud-status';
import { MIRROR_NOTICE } from './CloudMirror';
import { APPROVE_COPIES_CHATS, NeedsYouCloud } from './NeedsYouCloud';
import { NeedsYouCloudCopy } from './NeedsYouCloudCopy';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;

const view = { approved: true, on: true, stopping: false, firstSent: [], envFiles: [], chats: 0, syncedAt: null, error: null, projects: [{ path: '/repos/app', name: 'app', kept: false, github: true, reached: true }] };
const status = (copyingNotice: boolean) => ({ copyingNotice, view: { kind: 'none' } }) as unknown as MacCloudStatus;

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const mount = async (notice: boolean) => {
  const setCloudMirror = vi.fn(async () => view);
  (window as unknown as { sideboard: unknown }).sideboard = { getCloudMirror: async () => view, setCloudMirror };
  await act(async () => root.render(createElement(NeedsYouCloudCopy, { status: status(notice) })));
  const button = (text: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === text)!;
  return { setCloudMirror, button };
};

describe('Needs you: an update started copying', () => {
  it('says so once, with what goes and how to stop', async () => {
    expect(cloudNeedsYou(status(true))).toBe(true);
    const t = await mount(true);
    expect(container.textContent).toContain('Your chats are now copied to your cloud');
    expect(container.textContent).toContain('press Stop copying');
    expect(container.textContent).toContain('Keep on this Mac');
    expect(container.textContent).toContain(MIRROR_NOTICE);
    expect(container.textContent).toContain('Copied to your cloud: app.');
    await act(async () => t.button('OK').click());
    expect(t.setCloudMirror).toHaveBeenCalledWith({ noticed: true });
    expect(container.textContent).toBe('');
  });

  it('stops copying from the notice', async () => {
    const t = await mount(true);
    await act(async () => t.button('Stop copying').click());
    expect(t.setCloudMirror).toHaveBeenCalledWith({ stop: true });
    expect(container.textContent).toBe('');
  });

  it('is not there otherwise', async () => {
    expect(cloudNeedsYou(status(false))).toBe(false);
    await mount(false);
    expect(container.textContent).toBe('');
  });
});

describe('Approve your cloud host', () => {
  it('says that approving copies the chats', async () => {
    (window as unknown as { sideboard: unknown }).sideboard = { listCloudCandidates: async () => [], getCloudMcpPolicy: async () => null };
    const approve = { view: { kind: 'approve', code: 'AAAA', execCode: 'AAAA' }, mcpShare: { servers: [], notice: false } } as unknown as MacCloudStatus;
    await act(async () => root.render(createElement(NeedsYouCloud, { status: approve })));
    expect(container.textContent).toContain(APPROVE_COPIES_CHATS);
  });
});
