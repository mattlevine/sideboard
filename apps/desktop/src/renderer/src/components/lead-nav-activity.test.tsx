// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import type { Thread } from '@sideboard-ai/core';
import { loadChatSeen, markChatSeen } from '../lib/unread-worktrees';
import type { AppView } from '../lib/app-view';
import { Sidebar } from './Sidebar';

// The Lead nav item carries the Lead chat's state: working, unread, cleared.

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const REPLY = 'Opened two workspaces for you.';

function leadChat(status: Thread['status'], replied: boolean, extra: Partial<Thread> = {}): Thread {
  return {
    id: 'lead',
    title: 'Lead',
    status,
    sourceType: 'orchestration',
    sourceRef: 'goal',
    repoPath: '__global__',
    worktreePath: '/g',
    parentThreadId: null,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:01:00.000Z',
    agent: 'claude',
    messages: replied ? [{ role: 'agent', text: REPLY, ts: '2026-12-01T00:01:00.000Z' }] : [],
    queue: [],
    ...extra,
  } as unknown as Thread;
}

let container: HTMLElement;
let root: Root;

beforeEach(async () => {
  (window as unknown as { sideboard: unknown }).sideboard = {
    getLeadAgent: () => Promise.resolve({ threadId: 'lead' }),
    needsYouReviewPrs: () => Promise.resolve({ prs: [], ready: true }),
    getChatSeen: () => Promise.resolve({}),
    markChatSeen: () => Promise.resolve(),
  };
  await loadChatSeen();
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function render(lead: Thread, at: { view: AppView; selectedId: string | null } = { view: 'board', selectedId: null }) {
  const noop = () => {};
  await act(async () =>
    root.render(
      createElement(Sidebar, {
        threads: [lead],
        ...at,
        multiSelected: new Set<string>(),
        repoPath: '',
        onShowBoard: noop,
        onShowNeedsYou: noop,
        onShowOrgChart: noop,
        onShowAutomations: noop,
        onSelect: noop,
        onNew: noop,
        onPickRepo: noop,
        onToggleSidebar: noop,
      }),
    ),
  );
}

const item = () => container.querySelector('.sidebar-nav-btn')!;
const glyphs = () => [...item().querySelectorAll('.thread-status-icon')].map((el) => el.className);
const hasLeadIcon = () => item().querySelector('.nav-glyph') != null;

describe('the Lead nav item', () => {
  it('shows the working spinner in place of its icon while the Lead works, with no reply text', async () => {
    await render(leadChat('running', true));
    expect(glyphs()).toEqual(['thread-status-icon is-working']);
    expect(hasLeadIcon()).toBe(false);
    expect(item().textContent).toBe('Lead');
  });

  it('shows the queued glyph while a turn waits', async () => {
    await render(leadChat('queued', false));
    expect(glyphs()).toEqual(['thread-status-icon is-queued']);
  });

  it('shows the unread dot after a reply nobody opened, beside its own icon', async () => {
    await render(leadChat('idle', true));
    expect(glyphs()).toEqual(['thread-status-icon is-ready_for_review']);
    expect(item().querySelector('.sidebar-nav-mark .is-ready_for_review')).not.toBeNull();
    expect(hasLeadIcon()).toBe(true);
    expect(item().textContent).toBe('Lead');
  });

  it('clears the dot when the Lead is opened, and leaves it cleared after you leave', async () => {
    const lead = leadChat('idle', true);
    await render(lead, { view: 'thread', selectedId: 'lead' });
    expect(glyphs()).toEqual([]);
    // What App does when the chat is opened.
    act(() => void markChatSeen(lead));
    await render(lead);
    expect(glyphs()).toEqual([]);
    expect(hasLeadIcon()).toBe(true);
  });

  it('draws nothing while idle with nothing new', async () => {
    await render(leadChat('idle', false));
    expect(glyphs()).toEqual([]);
    expect(hasLeadIcon()).toBe(true);
  });

  it("uses the chat row's glyph, not the blue dot, when the Lead asks a question", async () => {
    await render(
      leadChat('idle', true, {
        agentBlock: { source: 'ask_user', reason: 'Which repo?', at: '2026-12-01T00:01:00.000Z' },
      } as Partial<Thread>),
    );
    expect(glyphs()).toEqual(['thread-status-icon is-needs_input']);
  });
});
