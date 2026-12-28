// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { NeedsYouAutomations } from './NeedsYouAutomations';
import { SchedulesSettings } from './SchedulesSettings';
import { reloadCommandAutomations } from '../lib/command-automations-status';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLElement;
let root: Root;
let rows: unknown[];
let proposals: unknown[];
let save: ReturnType<typeof vi.fn>;
let setEnabled: ReturnType<typeof vi.fn>;

const row = {
  id: 'cmd-1',
  name: 'Nightly check',
  command: 'sh check.sh',
  cwd: '/work',
  threadId: 'chat-1',
  when: { kind: 'every', every: '5m' },
  timeoutMinutes: 10,
  envKeys: [],
  enabled: true,
  nextRunAt: '2026-12-28T12:00:00.000Z',
  lastRunAt: '2026-12-28T11:55:00.000Z',
  lastError: null,
  runs: [{ at: '2026-12-28T11:55:00.000Z', threadId: 'chat-1' }],
  running: false,
  blocked: null as string | null,
};

beforeEach(() => {
  rows = [row];
  proposals = [];
  save = vi.fn(async () => ({ saved: false }));
  setEnabled = vi.fn(async () => ({ saved: true }));
  const all: Record<string, unknown> = {
    listSchedules: async () => [],
    getThreads: async () => [
      { id: 'chat-1', title: 'Alerts', sourceType: 'orchestration', status: 'idle', userSetTitle: true, branchName: 'global', worktreePath: '/tmp/global' },
    ],
    listCommandAutomations: async () => rows,
    listCommandProposals: async () => proposals,
    saveCommandAutomation: save,
    setCommandAutomationEnabled: setEnabled,
    getAppSettings: async () => ({}),
  };
  (window as unknown as { sideboard: unknown }).sideboard = new Proxy(all, {
    get: (target, key: string) =>
      key in target ? target[key] : /^on[A-Z]/.test(key) ? () => () => {} : () => Promise.resolve(null),
  });
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const button = (label: string) =>
  [...container.querySelectorAll('button')].find((el) => el.textContent?.trim() === label)!;

async function open(view: typeof SchedulesSettings | typeof NeedsYouAutomations) {
  await act(async () => root.render(createElement(view)));
  await act(async () => reloadCommandAutomations());
}

describe('command automations in the app', () => {
  it('lists one with its command, chat and that no model runs', async () => {
    await open(SchedulesSettings);
    const text = container.textContent ?? '';
    expect(text).toContain('Nightly check');
    expect(text).toContain('sh check.sh');
    expect(text).toContain('command, no model · reports to Alerts');
    expect(text).toContain('Reported');
  });

  it('keeps the editor open when the person cancels the confirmation', async () => {
    proposals = [{ id: 'p-1', name: 'Disk check', command: 'df -h', cwd: '/work', threadId: 'chat-1', when: { kind: 'every', every: '1h' } }];
    await open(SchedulesSettings);
    expect(container.textContent).toContain('Proposed by an agent: Disk check');
    await act(async () => button('Review').click());
    expect(container.querySelector('textarea')!.value).toBe('df -h');
    await act(async () => button('Review and save').click());
    expect(save).toHaveBeenCalledWith(
      expect.objectContaining({ command: 'df -h', cwd: '/work', threadId: 'chat-1', when: { kind: 'every', every: '1h' } }),
      null,
      'p-1',
    );
    expect(container.querySelector('textarea')).not.toBeNull();
  });

  it('puts one that cannot run in Needs you at once', async () => {
    rows = [{ ...row, blocked: 'The chat it reports to is archived or gone.' }];
    await open(NeedsYouAutomations);
    expect(container.textContent).toContain('Nightly check is not running');
    expect(container.textContent).toContain('archived or gone');
    await act(async () => button('Turn off').click());
    expect(setEnabled).toHaveBeenCalledWith('cmd-1', false);
  });
});
