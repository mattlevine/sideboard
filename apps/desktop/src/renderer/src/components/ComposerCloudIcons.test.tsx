// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerCloudIcons } from './ComposerCloudIcons';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const state = vi.hoisted(() => ({ status: null as unknown, rows: [] as unknown[] }));
vi.mock('../lib/cloud-status', () => ({ useCloudStatus: () => state.status, useCloudRowList: () => state.rows, refreshCloudRows: () => undefined }));

let container: HTMLElement;
let root: Root;
const keepWorkingHere = vi.fn(async () => true);
const releaseReturned = vi.fn(async () => undefined);

beforeEach(() => {
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  (window as unknown as { sideboard: unknown }).sideboard = { keepWorkingHere, releaseReturned };
  state.rows = [];
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.clearAllMocks();
});

const show = (lead: Record<string, unknown>[], rows: unknown[] = []) => {
  state.status = { view: { kind: 'none' }, lead };
  state.rows = rows;
  act(() => root.render(createElement(ComposerCloudIcons, { threadId: 'chat1', worktreePath: '/work/app/', cloud: null, status: 'idle' })));
};
const icons = () => [...container.querySelectorAll<HTMLButtonElement>('.cloud-icon')];
const popover = () => container.querySelector<HTMLElement>('[role="dialog"]:not([hidden])');
const press = (el: Element, key: string) => act(() => void el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true })));

describe('the cloud’s icons by the composer', () => {
  it('shows nothing for a checkout with nothing to say', () => {
    show([{ path: '/work/other', state: 'paused', at: null }]);
    expect(icons()).toEqual([]);
    expect(container.textContent).toBe('');
  });

  it('names the state, keeps the sentence in the tooltip, and announces it', () => {
    show([{ path: '/work/app', state: 'paused', at: null }]);
    const [icon] = icons();
    expect(icon!.getAttribute('aria-label')).toBe('Paused: can’t reach your cloud');
    const tip = document.getElementById(icon!.getAttribute('aria-describedby')!)!;
    expect(tip.textContent).toContain('send a message to go on here');
    expect(container.querySelector('[role="status"]')!.textContent).toBe('Paused: can’t reach your cloud');
    expect(icon!.classList.contains('needs-you')).toBe(false);
    expect(popover()).toBeNull();
  });

  it('opens what can be done on a click, moves focus there, and closes on Escape', async () => {
    show([{ path: '/work/app', state: 'paused', at: null, starting: true }]);
    const [icon] = icons();
    act(() => icon!.click());
    const button = popover()!.querySelector('button')!;
    expect(button.textContent).toBe('Continue without cloud work');
    expect(document.activeElement).toBe(button);
    await act(async () => button.click());
    expect(keepWorkingHere).toHaveBeenCalledWith('/work/app');
    press(button, 'Escape');
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(icon);
  });

  it('closes on a press outside it', () => {
    show([{ path: '/work/app', state: 'kept', at: null }]);
    act(() => icons()[0]!.click());
    expect(popover()!.textContent).toContain('both histories are kept');
    act(() => void document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })));
    expect(popover()).toBeNull();
  });

  it('marks held work as needing the person, with Release reachable', async () => {
    show([{ path: '/work/app', state: 'returned', at: null, note: 'held back', paths: ['.env'], release: true }]);
    const [icon] = icons();
    expect(icon!.classList.contains('needs-you')).toBe(true);
    expect(icon!.getAttribute('aria-label')).toBe('Back from your cloud, needs you');
    act(() => icon!.click());
    expect([...popover()!.querySelectorAll('button')].map((b) => b.textContent)).toEqual(['Release', 'Keep mine']);
    await act(async () => popover()!.querySelector('button')!.click());
    expect(releaseReturned).toHaveBeenCalledWith('/work/app');
  });

  it('says a cloud workspace’s failed setup and version mismatch as icons of this chat', () => {
    const row = { workspaceId: 'w1', own: { c1: 'chat1' }, chats: {}, asks: {}, answered: {}, setup: 'setup-failed', upgrade: true, machine: 'started' };
    show([], [row]);
    expect(icons().map((i) => i.getAttribute('aria-label'))).toEqual(['Your cloud needs an upgrade, needs you', 'Cloud workspace: setup failed, needs you']);
    act(() => icons()[1]!.click());
    expect(popover()!.querySelector('button')!.textContent).toBe('Run setup again');
  });
});
