// @vitest-environment happy-dom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ComposerCloudIcons } from './ComposerCloudIcons';
import { PlanQuestionsPanel } from './PlanQuestionsPanel';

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

  it('keeps keys pressed on an icon, or in what it opens, out of a question’s shortcuts', () => {
    state.status = { view: { kind: 'none' }, lead: [{ path: '/work/app', state: 'paused', at: null, starting: true }] };
    const onSubmit = vi.fn();
    const pending = { signature: 's', questions: [{ question: 'Which?', options: [{ label: 'One' }, { label: 'Two' }] }] };
    const corner = createElement(ComposerCloudIcons, { threadId: 'chat1', worktreePath: '/work/app', cloud: null, status: 'idle' });
    act(() => root.render(createElement(PlanQuestionsPanel, { pending, onSubmit, onDismiss: () => undefined, corner })));
    const option = (label: string) => [...container.querySelectorAll<HTMLButtonElement>('.plan-question-option')].find((b) => b.textContent!.includes(label))!;
    act(() => option('One').click());

    const [icon] = icons();
    press(icon!, 'Enter');
    press(icon!, '2');
    act(() => icon!.click());
    press(popover()!.querySelector('button')!, 'Enter');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(option('One').getAttribute('aria-pressed')).toBe('true');
    expect(option('Two').getAttribute('aria-pressed')).toBe('false');

    press(document.body, 'Enter');
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it('bounds the popover to the window and scrolls its sentence, not its buttons', () => {
    show([{ path: '/work/app', state: 'returned', at: null, note: 'held back', paths: Array.from({ length: 200 }, (_, i) => `file-${i}`), release: true }]);
    act(() => icons()[0]!.click());
    const text = popover()!.querySelector('.cloud-icon-popover-text')!;
    expect(text.textContent).toContain('file-199');
    expect(text.querySelector('button')).toBeNull();
    const css = readFileSync(join(__dirname, '../styles/global.css'), 'utf8');
    const rule = (selector: string) => css.split(`\n${selector} {`)[1]!.split('}')[0]!;
    expect(rule('.cloud-icon-popover-text')).toContain('overflow-y: auto');
    expect(rule('.cloud-icon-popover-text')).toContain('min-height: 0');
    expect(css).toMatch(/\.cloud-icon-popover \{[^}]*max-height: min\(360px, 50vh\)/);
  });
});
