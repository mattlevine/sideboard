// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Thread } from '@sideboard-ai/core';
import { listNeedsYouChats } from '../lib/home-board';
import { NeedsYouList } from './NeedsYouList';

// A `limit` completion verdict is a Needs you row: the first miss in the index, the whole card beside it.
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock('../lib/connector-status', () => ({ useConnectorPending: () => [] }));
vi.mock('../lib/mcp-servers-status', () => ({ useMcpSignInsNeeded: () => [] }));
vi.mock('./NeedsYouAutomations', () => ({ NeedsYouAutomations: () => null, useFailingAutomations: () => [] }));

const PR = 'https://github.com/o/r/pull/7';
const at = '2026-12-23T10:00:00.000Z';
const worker = {
  id: 'worker',
  title: 'Retry limit',
  sourceType: 'branch',
  sourceRef: 'main',
  branchName: 'retry-limit',
  worktreePath: '/wt/retry',
  repoPath: '/repo',
  agent: 'claude',
  status: 'idle',
  queue: [],
  parentThreadId: null,
  prUrl: PR,
  prState: 'OPEN',
  createdAt: at,
  updatedAt: at,
  messages: [],
  attachments: [],
  completionCheck: {
    prUrl: PR,
    workerThreadId: 'worker',
    status: 'limit',
    misses: ['No test covers the retry limit.', 'The doc is unchanged.'],
    attempts: 3,
    sendBacks: 2,
    sendBackLimit: 2,
    checker: 'Codex',
    criteria: 'done-when',
    at,
  },
} as unknown as Thread;

let container: HTMLElement;
let root: Root;
beforeEach(() => {
  (window as unknown as { sideboard: unknown }).sideboard = new Proxy(
    {},
    { get: (_t, key) => (String(key).startsWith('on') ? () => () => undefined : vi.fn(async () => null)) },
  );
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('Needs you → an unmet Done-when', () => {
  it('lists the first miss and shows the verdict with every miss', async () => {
    await act(async () =>
      root.render(
        createElement(NeedsYouList, {
          rows: listNeedsYouChats([worker]),
          reviews: [],
          reviewsReady: true,
          workspaces: [],
          onOpenThread: () => undefined,
          onCreatedThread: () => undefined,
          onRefresh: () => undefined,
        }),
      ),
    );
    const index = container.querySelector('.needs-you-item')!;
    expect(index.querySelector('.needs-you-kind')!.textContent).toBe('Done-when');
    expect(index.querySelector('.needs-you-item-sub')!.textContent).toBe('No test covers the retry limit.');
    const card = container.querySelector('.needs-you-card .proof-check')!;
    expect(card.textContent).toContain('Done-when not met');
    expect(card.textContent).toContain('Sent back 2 of 2. Left for you.');
    expect([...card.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'No test covers the retry limit.',
      'The doc is unchanged.',
    ]);
    // The card says it: no second copy of the miss as the title or reason.
    expect(container.querySelector('.needs-you-card .needs-you-title')).toBeNull();
    expect(container.querySelector('.needs-you-card .needs-you-reason')).toBeNull();
  });
});
