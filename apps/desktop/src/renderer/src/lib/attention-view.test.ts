// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Thread } from '@sideboard-ai/core';
import { countAttention } from './home-board';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  attentionGlyph,
  attentionOpenChatId,
  attentionReasonLine,
  chatMetaStateWord,
  attentionText,
  boardMetaParts,
  chatAttentionView,
  groupAttentionView,
} from './attention-view';
import { loadChatSeen, setReviewRequestedChatIds } from './unread-worktrees';
import { setPrOwnerChats } from './pr-owner-chats';
import { orgCardStatus } from './org-chart-layout';
import { fleetEntryState, OrgChart } from '../components/OrgChart';
import { ThreadStatusIcon } from '../components/ThreadStatusIcon';
import { NeedsYouIndexItem } from '../components/NeedsYouIndexItem';

const T0 = '2026-12-01T00:00:00.000Z';
const T1 = '2026-12-01T00:01:00.000Z';
const T2 = '2026-12-01T00:02:00.000Z';

function chat(id: string, over: Partial<Thread> = {}): Thread {
  return {
    id,
    title: id,
    sourceType: 'branch',
    sourceRef: 'main',
    branchName: `thread/${id}`,
    worktreePath: '/wt/shared',
    repoPath: '/repo',
    agent: 'claude',
    status: 'idle',
    queue: [],
    parentThreadId: null,
    prUrl: null,
    prTitle: null,
    prState: null,
    createdAt: T0,
    updatedAt: T1,
    messages: [],
    attachments: [],
    ...over,
  } as Thread;
}

const ask = { source: 'ask_user' as const, reason: 'Which PR first?', at: T2, onScreen: true };

let seen: Record<string, string> = {};

beforeEach(async () => {
  seen = {};
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => undefined, removeItem: () => undefined });
  vi.stubGlobal('window', {
    sideboard: {
      getChatSeen: async () => seen,
      importChatSeen: async () => 0,
      markChatSeen: async () => true,
      markChatUnseen: async () => true,
    },
  });
  await loadChatSeen();
});

afterEach(() => {
  setReviewRequestedChatIds(new Set());
  setPrOwnerChats([]);
  vi.unstubAllGlobals();
});

describe('desktop attention view', () => {
  it('reads seen marks: an unseen reply is ready for review, the open chat never is', async () => {
    seen = { a: T1 };
    await loadChatSeen();
    const a = chat('a', { messages: [{ role: 'agent', text: 'Done', ts: T2 }] });
    expect(chatAttentionView(a).attention).toBe('ready_for_review');
    expect(chatAttentionView(a, { active: true }).attention).toBe('idle');
  });

  it('a workspace row shows its most urgent chat, or the open chat while one is open', () => {
    const asking = chat('ask', { agentBlock: ask });
    const failed = chat('fail', { status: 'error', lastError: 'boom' });
    const running = chat('run', { status: 'running' });
    expect(groupAttentionView([running, failed, asking]).attention).toBe('needs_input');
    expect(groupAttentionView([running, failed]).attention).toBe('failed');
    expect(groupAttentionView([running, failed, asking], { active: true, selectedId: 'run' }).attention).toBe('working');
  });

  it("a workspace's failing CI turns only its PR owner red: the worker, not its review chat or fork", () => {
    const pr = { prUrl: 'https://github.com/o/r/pull/7', prState: 'OPEN', prChecksFailed: true };
    const review = chat('review', { ...pr, title: 'Review', createdAt: T0 });
    const worker = chat('worker', { ...pr, createdAt: T1 });
    const fork = chat('fork', { ...pr, title: 'Arsenal', createdAt: T2 });
    const group = [review, worker, fork];
    setPrOwnerChats(group);
    expect(group.map((t) => chatAttentionView(t).attention)).toEqual(['idle', 'failed', 'idle']);
    expect(orgCardStatus(fork).status).toBe('idle');
    expect(groupAttentionView(group)).toMatchObject({ attention: 'failed', cause: 'ci', chatId: 'worker' });
    // CI fixed: nothing stays red.
    const green = group.map((t) => ({ ...t, prChecksFailed: false }));
    setPrOwnerChats(green);
    expect(groupAttentionView(green).attention).toBe('idle');
  });

  it('draws one glyph per state; idle shows uncommitted work, done shows nothing', () => {
    expect(attentionGlyph({ attention: 'needs_input', cause: 'ask_user' })).toBe('needs_input');
    expect(attentionGlyph({ attention: 'failed', cause: 'ci' })).toBe('failed');
    expect(attentionGlyph({ attention: 'ready_for_review', cause: 'turn' })).toBe('ready_for_review');
    expect(attentionGlyph({ attention: 'working', cause: 'running' })).toBe('working');
    expect(attentionGlyph({ attention: 'working', cause: 'queued' })).toBe('queued');
    expect(attentionGlyph({ attention: 'idle', cause: 'none' }, true)).toBe('dirty');
    expect(attentionGlyph({ attention: 'idle', cause: 'none' })).toBe('none');
    expect(attentionGlyph({ attention: 'done', cause: 'merged' }, true)).toBe('none');
    expect(attentionGlyph({ attention: 'done', cause: 'archived' })).toBe('archived');
  });

  it('labels a glyph with the state word and the reason (text, not color alone)', () => {
    expect(attentionText({ attention: 'failed', cause: 'error', reason: 'gh: auth' })).toBe('Failed — gh: auth');
    expect(attentionText({ attention: 'working', cause: 'queued', reason: '' })).toBe('Working · queued');
    const html = renderToStaticMarkup(
      createElement(ThreadStatusIcon, { state: { attention: 'needs_input', cause: 'ask_user', reason: 'Which PR first?' } }),
    );
    expect(html).toContain('is-needs_input');
    expect(html).toContain('aria-label="Needs input — Which PR first?"');
  });

  it('the Board header counts chats in the same words', () => {
    const counts = countAttention(
      [chat('a', { agentBlock: ask }), chat('b', { status: 'error' }), chat('c', { status: 'running' }), chat('d')].map(
        (t) => chatAttentionView(t).attention,
      ),
    );
    expect(boardMetaParts(counts, 4)).toEqual([
      { text: '1 needs input', tone: 'needs_input' },
      { text: '1 failed', tone: 'failed' },
      { text: '1 working' },
      { text: '4 workspaces' },
    ]);
    expect(boardMetaParts(countAttention([]), 1)).toEqual([{ text: '1 workspace' }]);
  });

  it('a Needs you row takes its state color, never another one', () => {
    for (const tone of ['needs_input', 'failed', 'ready_for_review'] as const) {
      const html = renderToStaticMarkup(
        createElement(NeedsYouIndexItem, { kind: 'Error', tone, title: 'Docs cleanup', subtitle: 'x', selected: false, onSelect: () => undefined, onOpen: () => undefined }),
      );
      expect(html).toContain(`needs-you-kind is-${tone}`);
    }
  });

  it('a chat whose PR waits on your review is ready for review (the shared review snapshot feeds it)', () => {
    const review = chat('rev');
    expect(chatAttentionView(review).attention).toBe('idle');
    setReviewRequestedChatIds(new Set(['rev']));
    expect(chatAttentionView(review)).toMatchObject({ attention: 'ready_for_review', cause: 'review_requested' });
  });

  it('a closed workspace opens the chat behind its state, not a healthy sibling', () => {
    const healthy = chat('healthy', { createdAt: T0 });
    const broken = chat('broken', { status: 'error', lastError: 'boom' });
    const state = groupAttentionView([healthy, broken]);
    expect(state).toMatchObject({ attention: 'failed', chatId: 'broken' });
    expect(attentionOpenChatId(state, 'healthy')).toBe('broken');
    expect(attentionOpenChatId(groupAttentionView([healthy]), 'healthy')).toBe('healthy');
    expect(attentionOpenChatId(groupAttentionView([chat('w', { status: 'running' }), healthy]), 'healthy')).toBe('healthy');
  });

  it('the org chart reads attention: a crash is an error card, a reported wake is not blocked', () => {
    expect(orgCardStatus(chat('c', { status: 'stopped', stop: { kind: 'crash', reason: 'Process died', at: T2 } }))).toEqual({ status: 'error', reason: 'Process died' });
    expect(orgCardStatus(chat('r', { agentBlock: { source: 'reported', reason: 'Child blocked', at: T2 } })).status).toBe('idle');
    expect(fleetEntryState({ id: 'x', urgency: 'blocked', status: 'idle', blockedReason: 'Child blocked' }).attention).toBe('idle');
    expect(fleetEntryState({ id: 'x', urgency: 'blocked', status: 'error', blockedReason: 'boom' }).attention).toBe('failed');
  });

  it('every stripe uses its state color: amber needs input, red failed, blue ready for review', () => {
    const css = readFileSync(join(__dirname, '../styles/global.css'), 'utf8');
    const rule = (selector: string) => {
      const at = css.indexOf(`${selector} {`);
      expect(at, selector).toBeGreaterThan(-1);
      return css.slice(at, css.indexOf('}', at));
    };
    for (const s of ['.thread-item.is-blocked', '.board-card.is-blocked', '.child-chip.is-blocked', '.org-row.is-blocked', '.org-workspace.is-blocked']) {
      expect(rule(s)).toContain('var(--blocked)');
    }
    for (const s of ['.thread-item.is-failed', '.board-card.is-failed', '.child-chip.is-failed', '.org-row.is-failed', '.org-workspace.is-failed', '.needs-you-card.is-error']) {
      expect(rule(s)).toContain('var(--err)');
    }
    expect(rule('.needs-you-card.needs-you-review')).toContain('var(--accent)');
    expect(rule('.thread-status-icon.is-ready_for_review')).toContain('var(--accent)');
    // Working is never yellow: yellow would read as needs input.
    expect(css).not.toMatch(/\.thread-status-icon\.is-working[^{]*\{[^}]*--warn/);
  });

  it('the in-panel org chart draws each row from the chat state it is given', () => {
    const node = {
      id: 'o', title: 'Billing', chainIds: ['o'], status: 'idle', urgency: 'blocked', blockedReason: 'Child blocked',
      workspaces: [], orchestrators: [
        { id: 's', title: 'Sub', chainIds: ['s'], status: 'idle', urgency: 'blocked', blockedReason: 'notify', workspaces: [], orchestrators: [], rollup: { workspaces: 0, orchestrators: 0, blocked: 0, running: 0, idle: 0, urgency: 'idle' }, parentId: 'o', depth: 1 },
      ],
      rollup: { workspaces: 0, orchestrators: 1, blocked: 1, running: 0, idle: 0, urgency: 'blocked' }, parentId: null, depth: 0,
    };
    // Rows are drawn once the Sub-orchestrators list is opened, so this one needs a real DOM.
    vi.unstubAllGlobals();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const html = (stateOf?: (e: { id: string }) => { attention: 'failed' | 'idle'; cause: 'error' | 'none'; reason: string }) => {
      const el = document.createElement('div');
      const root = createRoot(el);
      act(() => root.render(createElement(OrgChart, { node, reportsTo: null, onSelect: () => undefined, ...(stateOf ? { stateOf } : {}) } as never)));
      act(() => el.querySelector<HTMLButtonElement>('.child-list-toggle')!.click());
      const drawn = el.innerHTML;
      act(() => root.unmount());
      return drawn;
    };
    expect(html()).toContain('org-row');
    // The fleet's "blocked" (an orchestrator-only wake) is not drawn as needs input.
    expect(html()).not.toContain('is-needs_input');
    expect(html(() => ({ attention: 'failed', cause: 'error', reason: 'boom' }))).toContain('is-failed');
  });
});

describe('attentionReasonLine', () => {
  const ci = { attention: 'failed' as const, cause: 'ci' as const, reason: 'CI failing' };
  it('drops "CI failing" when the pull request label already says it', () => {
    expect(attentionReasonLine(ci, 'ci_failing')).toBe('');
    // In the merge queue the label is not CI failing, so the reason stays.
    expect(attentionReasonLine(ci, 'approved')).toBe('CI failing');
    expect(attentionReasonLine(ci, null)).toBe('CI failing');
  });
  it('keeps an agent error or a question, and shows nothing for calm states', () => {
    expect(attentionReasonLine({ attention: 'failed', cause: 'error', reason: 'gh: auth' }, 'ci_failing')).toBe('gh: auth');
    expect(attentionReasonLine({ attention: 'needs_input', cause: 'ask_user', reason: 'Which base?' }, 'pending')).toBe('Which base?');
    expect(attentionReasonLine({ attention: 'ready_for_review', cause: 'turn', reason: 'Done.' }, 'pending')).toBe('');
  });
});

describe('chatMetaStateWord', () => {
  it('says the state once on a single-chat card: the card header has it', () => {
    expect(chatMetaStateWord('working', true)).toBeNull();
    expect(chatMetaStateWord('failed', true)).toBeNull();
  });
  it('keeps it on each chat of a multi-chat card, and never for idle or done', () => {
    expect(chatMetaStateWord('working', false)).toBe('working');
    expect(chatMetaStateWord('failed', false)).toBe('failed');
    expect(chatMetaStateWord('idle', false)).toBeNull();
    expect(chatMetaStateWord('done', false)).toBeNull();
  });
});
