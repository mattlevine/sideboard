import { describe, expect, it } from 'vitest';
import type { Thread } from '../types/thread.js';
import {
  assembleHomeBoard,
  classifyThreadColumn,
  classifyWorktreeColumn,
  classifyWorktreeListBadges,
} from './home-board.js';

// The left sidebar shows a Closed pill (`classifyWorktreeListBadges` with
// `{ closed: true }`). The Board does not: no Closed column, no pill, and a
// closed-unmerged worktree stays where it always went.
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

describe('closed pull requests on the Board', () => {
  it('keeps a closed PR in the New column, with no pill and no Closed column', () => {
    expect(classifyThreadColumn(closed)).toBe('new');
    expect(classifyWorktreeColumn([closed])).toBe('new');
    // The Board card calls the classifier without the sidebar option.
    expect(classifyWorktreeListBadges([closed], 'matt')).toEqual([]);
    const snap = assembleHomeBoard({ threads: [closed] });
    expect(Object.keys(snap.columns)).not.toContain('closed');
    expect(snap.columns.new.map((card) => card.kind === 'thread' && card.id)).toEqual(['shut']);
    expect(snap.columns.done).toHaveLength(0);
  });

  it('puts a reopened PR back in its open column', () => {
    expect(classifyWorktreeColumn([{ ...closed, prState: 'OPEN' }])).toBe('review');
  });
});
