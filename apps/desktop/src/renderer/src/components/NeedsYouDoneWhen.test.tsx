// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Thread } from '@sideboard-ai/core';
import { listNeedsYouChats } from '../lib/home-board';
import { NeedsYouList } from './NeedsYouList';

// A `limit` completion verdict is a Needs you row: what it asks in the index, the card and both answers beside it.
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
const answerDoneWhen = vi.fn(async () => undefined);
const sendToThread = vi.fn(async () => null);
beforeEach(() => {
  answerDoneWhen.mockClear();
  sendToThread.mockClear();
  (window as unknown as { sideboard: unknown }).sideboard = new Proxy(
    {},
    {
      get: (_t, key) => {
        if (key === 'answerDoneWhen') return answerDoneWhen;
        if (key === 'sendToThread') return sendToThread;
        return String(key).startsWith('on') ? () => () => undefined : vi.fn(async () => null);
      },
    },
  );
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const ASK = 'Done-when: 2 things are still missing. Send back to fix, or accept as is?';

async function render(onRefresh: () => void = () => undefined) {
  await act(async () =>
    root.render(
      createElement(NeedsYouList, {
        rows: listNeedsYouChats([worker]),
        reviews: [],
        reviewsReady: true,
        workspaces: [],
        onOpenThread: () => undefined,
        onCreatedThread: () => undefined,
        onRefresh,
      }),
    ),
  );
}

const button = (name: string) =>
  [...container.querySelectorAll<HTMLButtonElement>('.needs-you-card button')].find((b) => b.textContent === name)!;

describe('Needs you → an unmet Done-when', () => {
  it('asks what to do and shows the verdict with every miss', async () => {
    await render();
    const index = container.querySelector('.needs-you-item')!;
    expect(index.querySelector('.needs-you-kind')!.textContent).toBe('Done-when');
    expect(index.querySelector('.needs-you-item-sub')!.textContent).toBe(ASK);
    const card = container.querySelector('.needs-you-card .proof-check')!;
    expect(card.textContent).toContain('Done-when not met');
    expect(card.textContent).toContain('Sent back 2 of 2. Left for you.');
    expect([...card.querySelectorAll('li')].map((li) => li.textContent)).toEqual([
      'No test covers the retry limit.',
      'The doc is unchanged.',
    ]);
    // The title is the decision; only the card lists misses.
    expect(container.querySelector('.needs-you-card .needs-you-title')!.textContent).toBe(ASK);
    expect(container.querySelector('.needs-you-card .needs-you-reason')).toBeNull();
  });

  it.each([
    ['Send back to fix', 'send-back'],
    ['Accept as is', 'accept'],
  ])('offers %s, which answers the verdict on screen and sends no message of its own', async (name, choice) => {
    const refresh = vi.fn();
    await render(refresh);
    expect(button('Send back to fix')).toBeDefined();
    expect(button('Accept as is')).toBeDefined();
    await act(async () => button(name).click());
    expect(answerDoneWhen).toHaveBeenCalledWith({ chatId: 'worker', choice, at });
    expect(sendToThread).not.toHaveBeenCalled();
    expect(refresh).toHaveBeenCalled();
  });
});
