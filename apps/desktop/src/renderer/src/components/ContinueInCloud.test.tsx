// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CloudPromptReview, CloudPromptView } from '@sideboard-ai/core';
import { ContinueInCloud } from './ContinueInCloud';

// "Continue in cloud when the Mac is closed" on a prompt automation (F17).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const off: CloudPromptView = { id: 'auto-1', state: 'off', status: '', claude: true, line: null, approvedAt: null, changes: [] };

const review: CloudPromptReview = {
  token: 'shown-1',
  id: 'auto-1',
  name: 'Example watch',
  when: 'Every 6h',
  agent: 'Claude Code',
  prompt: 'Check the example project.',
  attachments: [],
  leaves: ['Copied to your cloud: your prompt, 2 files and your Vercel token.'],
  risk: 'It can reach only the approved sites.',
  project: 'example/repo',
  source: [{ path: '/Users/example/scripts/check.py', why: 'The prompt runs it.' }],
  instructions: [],
  outside: [{ path: '/Users/example/notes.md', why: 'An instruction file.' }],
  without: [],
  state: [],
  open: false,
  sites: ['api.example.com'],
  tools: [],
  mcp: [],
  keys: [],
  command: null,
  limits: ['Vercel: reading web in Example team.'],
  queries: [{ project: 'web', text: 'select count(*) from example_table' }],
  unchecked: [{ id: 'u1', what: 'One query is built while it runs', accepted: false }],
  functions: [],
  vercel: null,
  supabase: null,
  postsTo: null,
  postChoices: [],
  cannotFollow: [],
  notCovered: [],
  blockers: [],
  answers: {},
};

let container: HTMLElement;
let root: Root;
let view: CloudPromptView | null = off;
let shown: CloudPromptReview = review;
const reviewCloudPrompt = vi.fn(async (_id: string, _answers?: unknown) => shown);
const approveCloudPrompt = vi.fn(async (_token: string) => true);
const stopCloudPrompt = vi.fn(async () => undefined);

beforeEach(() => {
  for (const fn of [reviewCloudPrompt, approveCloudPrompt, stopCloudPrompt]) fn.mockClear();
  view = off;
  shown = review;
  (window as unknown as { sideboard: unknown }).sideboard = {
    getCloudPrompt: async () => view,
    reviewCloudPrompt,
    approveCloudPrompt,
    stopCloudPrompt,
    onCloudChanged: () => () => {},
    onSchedulesChanged: () => () => {},
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const render = (unsaved = false) => act(async () => root.render(createElement(ContinueInCloud, { id: 'auto-1', unsaved })));
const toggle = () => container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
const screen = () => document.querySelector<HTMLElement>('.cloud-review');
const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === label)!;
const press = (el: HTMLElement) => act(async () => el.click());
/** The switch, then Continue past being told what preparing the list sends. */
const openReview = async () => {
  await press(toggle());
  await press(button('Continue'));
};

describe('Continue in cloud on a prompt automation', () => {
  it('shows nothing where the host cannot run prompt automations', async () => {
    view = null;
    await render();
    expect(container.innerHTML).toBe('');
  });

  it('says preparing the list sends the job to Claude, and sends nothing until the person goes on', async () => {
    await render();
    expect(container.textContent).not.toContain('leaves this Mac');
    await press(toggle());
    expect(container.textContent).toContain('Preparing the list sends this job’s prompt and files to Claude, as running it does.');
    expect(reviewCloudPrompt).not.toHaveBeenCalled();
    await press(button('Cancel'));
    expect(button('Continue')).toBeUndefined();
    expect(reviewCloudPrompt).not.toHaveBeenCalled();
    await openReview();
    expect(reviewCloudPrompt).toHaveBeenCalledTimes(1);
  });

  it('says it again before reading a changed one, and does not say a job on another agent runs on Claude', async () => {
    view = { ...off, state: 'changed', status: 'Changed since you approved.', claude: false };
    await render();
    await press(button('Review and approve again'));
    expect(container.textContent).toContain('Preparing the list sends this job’s prompt and files to Claude.');
    expect(reviewCloudPrompt).not.toHaveBeenCalled();
    await press(button('Continue'));
    expect(reviewCloudPrompt).toHaveBeenCalledTimes(1);
  });

  it('shows the Supabase projects the code names as fixed, and picks only one it does not', async () => {
    shown = { ...review, supabase: { found: [{ id: 'ref-a', name: 'Greenhouse data' }], choose: null } };
    await render();
    await openReview();
    expect(screen()!.textContent).toContain('Greenhouse data');
    expect(screen()!.querySelector('select')).toBeNull();
    await press(button('Cancel'));

    shown = { ...shown, supabase: { found: shown.supabase!.found, choose: [{ id: 'ref-b', name: 'Shed data', selected: false }] } };
    await openReview();
    expect(screen()!.querySelector('select')!.value).toBe('');
    expect(screen()!.textContent).toContain('One more that its code does not name');
  });

  it('says in one line that nothing fixes what a run checks, and shows the command where one does', async () => {
    await render();
    await openReview();
    expect(screen()!.textContent).toContain('No fixed command: the agent decides what to run, so a skipped check goes unnoticed.');
    await press(button('Cancel'));

    shown = { ...review, command: 'python3 check.py' };
    await openReview();
    expect(screen()!.textContent).toContain('python3 check.py');
    expect(screen()!.textContent).not.toContain('No fixed command');
  });

  it('lets no Vercel project be picked past what a run takes', async () => {
    const project = (name: string, selected: boolean) => ({ id: name, name, selected });
    shown = { ...review, vercel: { teamId: 't', teams: [{ id: 't', name: 'Garden' }], projects: [project('bed-1', true), project('bed-2', true), project('bed-3', false)], max: 2, more: false } };
    await render();
    await openReview();
    const box = (name: string) => [...screen()!.querySelectorAll('label')].find((l) => l.textContent === name)!.querySelector('input')!;
    expect(box('bed-3').disabled).toBe(true);
    expect(box('bed-1').disabled).toBe(false);
    expect(screen()!.textContent).toContain('A run reads at most 2 projects.');
  });

  it('is off until the person approves what is shown', async () => {
    await render();
    expect(toggle().checked).toBe(false);
    await openReview();
    expect(screen()!.textContent).toContain('select count(*) from example_table');
    expect(screen()!.textContent).toContain('The prompt runs it.');
    expect(screen()!.textContent).toContain(review.risk);
    expect(approveCloudPrompt).not.toHaveBeenCalled();
    expect(toggle().checked).toBe(false);
    await press(button('Approve'));
    expect(approveCloudPrompt).toHaveBeenCalledWith('shown-1');
    expect(screen()).toBeNull();
  });

  it('keeps the screen open when the person says no in the confirmation', async () => {
    approveCloudPrompt.mockResolvedValueOnce(false);
    await render();
    await openReview();
    await press(button('Approve'));
    expect(screen()).not.toBeNull();
  });

  it('cannot approve while something blocks it', async () => {
    shown = { ...review, blockers: ['Connect Vercel in Settings → Connectors'] };
    await render();
    await openReview();
    expect(screen()!.textContent).toContain('Connect Vercel');
    expect(button('Approve').disabled).toBe(true);
  });

  it('reads it again with each choice', async () => {
    await render();
    await openReview();
    await press(button('Remove'));
    expect(reviewCloudPrompt).toHaveBeenLastCalledWith('auto-1', { without: ['/Users/example/notes.md'] });
    const unchecked = [...screen()!.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')].at(-1)!;
    await press(unchecked);
    expect(reviewCloudPrompt).toHaveBeenLastCalledWith('auto-1', { accepted: ['u1'] });
  });

  it('switches off without a review, and not on over unsaved changes', async () => {
    await render(true);
    expect(toggle().disabled).toBe(true);
    view = { ...off, state: 'ready', status: 'On.' };
    await render(false);
    act(() => root.unmount());
    root = createRoot(container);
    await render();
    expect(toggle().checked).toBe(true);
    await press(toggle());
    expect(stopCloudPrompt).toHaveBeenCalledWith('auto-1');
    expect(reviewCloudPrompt).not.toHaveBeenCalled();
  });
});
