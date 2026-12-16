import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { Thread } from '@sideboard-ai/core';
import { countAttention } from './home-board';
import {
  attentionGlyph,
  attentionText,
  boardMetaParts,
  chatAttentionView,
  groupAttentionView,
} from './attention-view';
import { loadChatSeen } from './unread-worktrees';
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
});
