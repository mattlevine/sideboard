// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { CloudRunsView } from '@sideboard-ai/core';
import { CloudKeyWarnings } from './CloudKeyWarnings';
import { CloudRuns } from './CloudRuns';

// What a command automation needs to run in the person's cloud (F17).
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const view: CloudRunsView = {
  id: 'auto-1',
  state: 'ready',
  status: 'Ready',
  changes: ['Command: python3 check.py → python3 check.py --all'],
  approvedAt: 1,
  draft: {
    sourceFiles: ['/Users/example/scripts/check.py'],
    limits: { maxRequestsPerRun: 20, vercel: { teamId: 'team_example', projects: ['prj_example'], maxWindowMinutes: 30 } },
    safeToRunTwice: true,
    keyExpiry: { VERCEL_TOKEN: '2027-02-01' },
  },
  keyNames: ['VERCEL_TOKEN'],
  stateFiles: [],
  warnings: [],
};

let container: HTMLElement;
let root: Root;
let shown: CloudRunsView | null = view;
const approveCloudRuns = vi.fn(async () => ({ saved: true }));
const stopCloudRuns = vi.fn(async () => undefined);
beforeEach(() => {
  approveCloudRuns.mockClear();
  shown = view;
  (window as unknown as { sideboard: unknown }).sideboard = {
    getCloudRuns: async () => shown,
    approveCloudRuns,
    stopCloudRuns,
    listCloudKeyWarnings: async () => [{ id: 'auto-1', name: 'Example', key: 'VERCEL_TOKEN', expires: '2027-01-05', days: 5 }],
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

const button = (label: string) => [...container.querySelectorAll('button')].find((b) => b.textContent === label)!;

describe('Cloud runs on a command automation', () => {
  it('shows nothing while the host cannot run automations', async () => {
    shown = null;
    await act(async () => root.render(createElement(CloudRuns, { id: 'auto-1' })));
    expect(container.innerHTML).toBe('');
  });

  it('shows what changed and sends the same choices to be reviewed, or stops', async () => {
    await act(async () => root.render(createElement(CloudRuns, { id: 'auto-1' })));
    expect(container.textContent).toContain('Ready');
    expect(container.textContent).toContain('python3 check.py --all');
    expect(container.textContent).not.toContain('Supabase');
    await act(async () => button('Review and approve again').click());
    expect(approveCloudRuns).toHaveBeenCalledWith('auto-1', view.draft);
    await act(async () => button('Stop cloud runs').click());
    expect(stopCloudRuns).toHaveBeenCalledWith('auto-1');
  });

  it('says in Needs you that a key is about to expire', async () => {
    await act(async () => root.render(createElement(CloudKeyWarnings)));
    expect(container.textContent).toContain('VERCEL_TOKEN');
    expect(container.textContent).toContain('Example');
  });
});
