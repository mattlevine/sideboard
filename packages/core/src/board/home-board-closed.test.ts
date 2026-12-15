import { describe, expect, it } from 'vitest';
import type { Thread } from '../types/thread.js';
import {
  assembleHomeBoard,
  classifyThreadColumn,
  classifyWorktreeColumn,
  classifyWorktreeListBadges,
} from './home-board.js';

// A PR closed without merging is not new or open work: it is in no Board
// column. The left sidebar labels it Closed instead (`{ closed: true }`).
// A reopened PR (`OPEN` again) returns to its normal column.
const closed = {
  id: 'shut',
  title: 'Shut',
  sourceType: 'branch',
  sourceRef: 'main',
  branchName: 'thread/shut',
  worktreePath: '/wt/shut',
  repoPath: '/repo',
  agent: 'claude',
  model: null,
  effort: 'high',
  fast: false,
  planMode: false,
  sessionId: null,
  autonomy: 'default',
  sourceIsFork: false,
  status: 'idle',
  queue: [],
  parentThreadId: null,
  devPort: null,
  prUrl: 'https://github.com/acme/app/pull/12',
  prTitle: null,
  prState: 'CLOSED',
  prAuthorLogin: 'matt',
  stackId: null,
  stackLayer: null,
  userSetTitle: false,
  createdAt: '2026-08-01T00:00:00.000Z',
  updatedAt: '2026-08-01T00:00:00.000Z',
  messages: [],
  attachments: [],
} as Thread;

const open = (id: string, extra: Partial<Thread> = {}): Thread => ({
  ...closed,
  id,
  worktreePath: `/wt/${id}`,
  prUrl: `https://github.com/acme/app/pull/${id.length + 20}`,
  prState: 'OPEN',
  ...extra,
});

function boardColumnOf(snap: ReturnType<typeof assembleHomeBoard>, id: string): string[] {
  return Object.entries(snap.columns)
    .filter(([, cards]) => cards.some((card) => card.kind === 'thread' && card.id === id))
    .map(([col]) => col);
}

describe('closed pull requests on the Board', () => {
  it('puts a closed-unmerged PR in no column', () => {
    expect(classifyThreadColumn(closed)).toBeNull();
    expect(classifyWorktreeColumn([closed])).toBeNull();
    // Lowercase state from an older cache reads the same.
    expect(classifyWorktreeColumn([{ ...closed, prState: 'closed' }])).toBeNull();
    // A sibling chat with no PR does not pull the checkout back into New.
    expect(classifyWorktreeColumn([closed, { ...closed, id: 'chat', prUrl: null, prState: null }])).toBeNull();

    const snap = assembleHomeBoard({ threads: [closed, open('live')] });
    expect(boardColumnOf(snap, 'shut')).toEqual([]);
    expect(boardColumnOf(snap, 'live')).toEqual(['review']);
    expect(snap.totals.threads).toBe(1);
    expect(snap.totals.new).toBe(0);
    expect(Object.keys(snap.columns)).not.toContain('closed');
  });

  it('returns a reopened PR to its normal column', () => {
    const reopened = (extra: Partial<Thread>) => classifyWorktreeColumn([{ ...closed, prState: 'OPEN', ...extra }]);
    expect(classifyThreadColumn({ ...closed, prState: 'OPEN' })).toBe('review');
    expect(reopened({})).toBe('review');
    expect(reopened({ prIsDraft: true })).toBe('draft');
    expect(reopened({ prReviewDecision: 'APPROVED' })).toBe('approved');

    const snap = assembleHomeBoard({ threads: [{ ...closed, prState: 'OPEN' }] });
    expect(boardColumnOf(snap, 'shut')).toEqual(['review']);
  });

  it('keeps merged in Merged and a closed PR beside an open one on that open column', () => {
    expect(classifyWorktreeColumn([{ ...closed, prState: 'MERGED' }])).toBe('done');
    expect(classifyWorktreeColumn([closed, { ...closed, id: 'next', prState: 'OPEN', prIsDraft: true }])).toBe(
      'draft',
    );
  });

  it('still badges it Closed for the sidebar', () => {
    expect(classifyWorktreeListBadges([closed], 'matt', '', { closed: true }).map((b) => b.id)).toEqual(['closed']);
  });
});
