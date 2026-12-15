import { describe, expect, it } from 'vitest';
import type { Thread } from '../types/thread.js';
import {
  BOARD_PAGE_SIZE,
  assembleHomeBoard,
  backlogIssues,
  backlogPins,
  boardIssueKey,
  boardPrKey,
  classifyThreadColumn,
  classifyWorktreeColumn,
  classifyWorktreeListBadges,
  classifyWorktreeOwnership,
  worktreeMatchesOwnership,
  groupHomeBoardWorktrees,
  DEFAULT_WORKTREE_SORT,
  isHomeBoardThread,
  listNeedsYouChats,
  needsYouReviewChatId,
  compactPreview,
  markdownPreviewSource,
  latestVisibleMessageText,
  dedupeBoardIssues,
  dedupeBoardPrs,
  defaultTicketScope,
  findBoardIssue,
  findBoardPr,
  findLiveThreadForCreate,
  findLiveThreadForCreateSource,
  haystackMatches,
  isAccountWideIssueSource,
  issueInTicketScope,
  issueNeedsWorkspacePick,
  issueSearchText,
  pickDefaultRepoPath,
  prSearchText,
  reviewPrs,
  syncBoardPins,
  threadMatchesIssue,
  threadMatchesPr,
  threadSearchText,
  tokenizeQuery,
  visiblePage,
  type BoardIssue,
  type BoardPin,
  type BoardPr,
} from './home-board.js';

function thread(
  partial: Partial<Thread> & Pick<Thread, 'id'>,
): Thread {
  return {
    title: partial.title ?? 't',
    sourceType: partial.sourceType ?? 'branch',
    sourceRef: partial.sourceRef ?? 'main',
    branchName: partial.branchName ?? 'feature',
    worktreePath: partial.worktreePath ?? `/wt/${partial.id}`,
    repoPath: partial.repoPath ?? '/repo',
    agent: partial.agent ?? 'claude',
    model: partial.model ?? null,
    effort: partial.effort ?? 'high',
    fast: partial.fast ?? false,
    planMode: partial.planMode ?? false,
    sessionId: partial.sessionId ?? null,
    autonomy: partial.autonomy ?? 'default',
    sourceIsFork: partial.sourceIsFork ?? false,
    status: partial.status ?? 'idle',
    queue: partial.queue ?? [],
    parentThreadId: partial.parentThreadId ?? null,
    devPort: partial.devPort ?? null,
    prUrl: partial.prUrl ?? null,
    prTitle: partial.prTitle ?? null,
    prState: partial.prState ?? null,
    stackId: partial.stackId ?? null,
    stackLayer: partial.stackLayer ?? null,
    userSetTitle: partial.userSetTitle ?? false,
    createdAt: partial.createdAt ?? '2026-08-01T00:00:00.000Z',
    updatedAt: partial.updatedAt ?? '2026-08-01T00:00:00.000Z',
    messages: partial.messages ?? [],
    attachments: partial.attachments ?? [],
    lastError: partial.lastError,
    ...partial,
  };
}

function pin(
  partial: Partial<BoardPin> & Pick<BoardPin, 'id' | 'kind' | 'ref'>,
): BoardPin {
  return {
    repoPath: '/repo',
    addedAt: '2026-08-01T00:00:00.000Z',
    title: partial.title ?? partial.ref,
    needsWorkspacePick: false,
    ...partial,
  };
}

function issue(partial: Partial<BoardIssue> & Pick<BoardIssue, 'identifier' | 'title'>): BoardIssue {
  return {
    id: partial.id ?? partial.identifier,
    identifier: partial.identifier,
    title: partial.title,
    url: partial.url ?? '',
    labels: partial.labels ?? [],
    provider: partial.provider,
    repoPath: partial.repoPath ?? '/repo',
    needsWorkspacePick: partial.needsWorkspacePick ?? false,
    ...partial,
  };
}

describe('isHomeBoardThread', () => {
  it('includes every worktree chat and excludes orchestration', () => {
    expect(isHomeBoardThread(thread({ id: 'b', sourceType: 'branch' }))).toBe(true);
    expect(isHomeBoardThread(thread({ id: 't', sourceType: 'ticket' }))).toBe(true);
    expect(isHomeBoardThread(thread({ id: 'p', sourceType: 'pr' }))).toBe(true);
    expect(isHomeBoardThread(thread({ id: 'a', sourceType: 'adopt' }))).toBe(true);
    expect(
      isHomeBoardThread(thread({ id: 'c', sourceType: 'branch', cowboy: true })),
    ).toBe(true);
    expect(
      isHomeBoardThread(
        thread({
          id: 'o',
          sourceType: 'orchestration',
          repoPath: '__global__',
        }),
      ),
    ).toBe(false);
    expect(
      isHomeBoardThread(
        thread({ id: 'legacy', sourceType: 'orchestration', repoPath: '/repo' }),
      ),
    ).toBe(false);
    expect(
      isHomeBoardThread(thread({ id: 'g', sourceType: 'branch', repoPath: '__global__' })),
    ).toBe(false);
  });
});

describe('classifyThreadColumn', () => {
  it('maps merged and open PR into path-to-merge columns', () => {
    expect(classifyThreadColumn(thread({ id: 'a', status: 'archived' }))).toBe('new');
    expect(classifyThreadColumn(thread({ id: 'q', status: 'queued' }))).toBe('new');
    expect(classifyThreadColumn(thread({ id: 'r', status: 'running' }))).toBe('new');
    expect(classifyThreadColumn(thread({ id: 'e', status: 'error' }))).toBe('new');
    expect(classifyThreadColumn(thread({ id: 'b', status: 'broken' }))).toBe('new');
    expect(
      classifyThreadColumn(
        thread({ id: 'ie', status: 'idle', lastError: 'provider 429' }),
      ),
    ).toBe('new');
    expect(
      classifyThreadColumn(
        thread({
          id: 'pr',
          status: 'idle',
          prUrl: 'https://github.com/acme/app/pull/1',
          prState: 'OPEN',
        }),
      ),
    ).toBe('review');
    expect(
      classifyThreadColumn(
        thread({
          id: 'merged',
          status: 'idle',
          prUrl: 'https://github.com/acme/app/pull/2',
          prState: 'MERGED',
        }),
      ),
    ).toBe('done');
  });

  it('keeps an open PR in Review even while running or errored', () => {
    expect(
      classifyThreadColumn(
        thread({
          id: 'err-pr',
          status: 'idle',
          lastError: 'ci failed',
          prUrl: 'https://github.com/acme/app/pull/3',
          prState: 'OPEN',
        }),
      ),
    ).toBe('review');
    expect(
      classifyThreadColumn(
        thread({
          id: 'run-pr',
          status: 'running',
          prUrl: 'https://github.com/acme/app/pull/4',
          prState: 'OPEN',
        }),
      ),
    ).toBe('review');
    expect(
      classifyThreadColumn(
        thread({
          id: 'run-merged',
          status: 'running',
          prUrl: 'https://github.com/acme/app/pull/5',
          prState: 'MERGED',
        }),
      ),
    ).toBe('done');
  });

  it('puts an open draft PR in Draft', () => {
    expect(
      classifyThreadColumn(
        thread({
          id: 'draft',
          prUrl: 'https://github.com/acme/app/pull/6',
          prState: 'OPEN',
          prIsDraft: true,
        }),
      ),
    ).toBe('draft');
    expect(
      classifyWorktreeColumn([
        thread({ id: 'chat' }),
        thread({
          id: 'pr',
          prUrl: 'https://github.com/acme/app/pull/6',
          prState: 'OPEN',
          prIsDraft: true,
        }),
      ]),
    ).toBe('draft');
    expect(
      classifyThreadColumn(
        thread({
          id: 'approved',
          prUrl: 'https://github.com/acme/app/pull/7',
          prState: 'OPEN',
          prReviewDecision: 'APPROVED',
        }),
      ),
    ).toBe('approved');
    expect(
      classifyWorktreeColumn([
        thread({
          id: 'approved',
          prUrl: 'https://github.com/acme/app/pull/7',
          prState: 'OPEN',
          prReviewDecision: 'APPROVED',
        }),
      ]),
    ).toBe('approved');
    expect(
      classifyThreadColumn(
        thread({
          id: 'draft-approved',
          prUrl: 'https://github.com/acme/app/pull/8',
          prState: 'OPEN',
          prIsDraft: true,
          prReviewDecision: 'APPROVED',
        }),
      ),
    ).toBe('draft');
  });
});

describe('closed pull requests on the Board', () => {
  // The left sidebar shows a Closed pill (`classifyWorktreeListBadges` with
  // `{ closed: true }`). The Board does not: no Closed column, no pill, and a
  // closed-unmerged worktree stays where it always went.
  const closed = thread({
    id: 'shut',
    prUrl: 'https://github.com/acme/app/pull/12',
    prState: 'CLOSED',
    prAuthorLogin: 'matt',
  });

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

describe('classifyWorktreeOwnership', () => {
  it('treats authored PRs and local WIP as mine', () => {
    expect(
      classifyWorktreeOwnership(
        [thread({ id: 'wip', sourceType: 'ticket' })],
        'matt',
      ),
    ).toBe('mine');
    expect(
      classifyWorktreeOwnership(
        [
          thread({
            id: 'own',
            sourceType: 'ticket',
            prUrl: 'https://github.com/acme/app/pull/1',
            prAuthorLogin: 'matt',
          }),
        ],
        'matt',
      ),
    ).toBe('mine');
  });

  it('treats someone else\'s PR as reviewing', () => {
    expect(
      classifyWorktreeOwnership(
        [
          thread({
            id: 'theirs',
            sourceType: 'pr',
            prUrl: 'https://github.com/acme/app/pull/2',
            prAuthorLogin: 'sam',
          }),
        ],
        'matt',
      ),
    ).toBe('reviewing');
  });

  it('treats create-from-PR as reviewing when author is unknown', () => {
    expect(
      classifyWorktreeOwnership(
        [
          thread({
            id: 'review',
            sourceType: 'pr',
            prUrl: 'https://github.com/acme/app/pull/3',
          }),
        ],
        'matt',
      ),
    ).toBe('reviewing');
  });

  it('does not mark create-from-PR as reviewing before the viewer login loads', () => {
    expect(
      classifyWorktreeOwnership(
        [
          thread({
            id: 'review',
            sourceType: 'pr',
            prUrl: 'https://github.com/acme/app/pull/3',
            prAuthorLogin: 'matt',
          }),
        ],
        '',
      ),
    ).toBe('mine');
  });

  it('treats review-requested PRs as reviewing when you are not the author', () => {
    expect(
      classifyWorktreeOwnership(
        [
          thread({
            id: 'asked',
            sourceType: 'branch',
            prUrl: 'https://github.com/acme/app/pull/4',
            prAuthorLogin: 'sam',
            prReviewerLogins: ['matt'],
          }),
        ],
        'matt',
      ),
    ).toBe('reviewing');
  });

  it('filters All / Mine / Reviewing', () => {
    const mine = [
      thread({
        id: 'mine',
        sourceType: 'ticket',
        prUrl: 'https://github.com/acme/app/pull/1',
        prAuthorLogin: 'matt',
      }),
    ];
    const reviewing = [
      thread({
        id: 'review',
        sourceType: 'pr',
        prUrl: 'https://github.com/acme/app/pull/2',
        prAuthorLogin: 'sam',
      }),
    ];
    expect(worktreeMatchesOwnership(mine, 'all', 'matt')).toBe(true);
    expect(worktreeMatchesOwnership(reviewing, 'all', 'matt')).toBe(true);
    expect(worktreeMatchesOwnership(mine, 'mine', 'matt')).toBe(true);
    expect(worktreeMatchesOwnership(reviewing, 'mine', 'matt')).toBe(false);
    expect(worktreeMatchesOwnership(mine, 'reviewing', 'matt')).toBe(false);
    expect(worktreeMatchesOwnership(reviewing, 'reviewing', 'matt')).toBe(true);
  });
});

describe('groupHomeBoardWorktrees', () => {
  it('collapses sibling chats on the same checkout and keeps created order', () => {
    const groups = groupHomeBoardWorktrees([
      thread({
        id: 'old',
        worktreePath: '/wt/login',
        createdAt: '2026-08-01T00:00:00.000Z',
        updatedAt: '2026-08-03T00:00:00.000Z',
      }),
      thread({
        id: 'new',
        worktreePath: '/wt/login/',
        createdAt: '2026-08-02T00:00:00.000Z',
        updatedAt: '2026-08-04T00:00:00.000Z',
      }),
      thread({
        id: 'other',
        worktreePath: '/wt/other',
        createdAt: '2026-08-03T00:00:00.000Z',
        updatedAt: '2026-08-02T00:00:00.000Z',
      }),
    ]);
    // Newest worktree first; chats inside a checkout stay oldest-first.
    expect(groups.map((g) => g.map((t) => t.id))).toEqual([['other'], ['old', 'new']]);
    const afterRun = groupHomeBoardWorktrees([
      thread({
        id: 'old',
        worktreePath: '/wt/login',
        createdAt: '2026-08-01T00:00:00.000Z',
        updatedAt: '2026-08-10T00:00:00.000Z',
      }),
      thread({
        id: 'new',
        worktreePath: '/wt/login/',
        createdAt: '2026-08-02T00:00:00.000Z',
        updatedAt: '2026-08-11T00:00:00.000Z',
      }),
      thread({
        id: 'other',
        worktreePath: '/wt/other',
        createdAt: '2026-08-03T00:00:00.000Z',
        updatedAt: '2026-08-02T00:00:00.000Z',
      }),
    ]);
    expect(afterRun.map((g) => g.map((t) => t.id))).toEqual([['other'], ['old', 'new']]);
    expect(DEFAULT_WORKTREE_SORT).toBe('created');
    expect(
      groupHomeBoardWorktrees(
        [
          thread({
            id: 'z',
            title: 'Zebra',
            worktreePath: '/wt/z',
            userSetTitle: true,
            createdAt: '2026-08-01T00:00:00.000Z',
          }),
          thread({
            id: 'a',
            title: 'Alpha',
            worktreePath: '/wt/a',
            userSetTitle: true,
            createdAt: '2026-08-02T00:00:00.000Z',
          }),
        ],
        'name',
      ).map((g) => g[0]?.id),
    ).toEqual(['a', 'z']);
    expect(
      groupHomeBoardWorktrees(
        [
          thread({
            id: 'old',
            worktreePath: '/wt/login',
            createdAt: '2026-08-01T00:00:00.000Z',
            updatedAt: '2026-08-01T00:00:00.000Z',
          }),
          thread({
            id: 'hot',
            worktreePath: '/wt/other',
            createdAt: '2026-08-02T00:00:00.000Z',
            updatedAt: '2026-08-09T00:00:00.000Z',
          }),
        ],
        'activity',
      ).map((g) => g[0]?.id),
    ).toEqual(['hot', 'old']);
    expect(
      classifyWorktreeColumn([
        thread({ id: 'chat' }),
        thread({
          id: 'pr',
          prUrl: 'https://github.com/acme/app/pull/1',
          prState: 'OPEN',
        }),
      ]),
    ).toBe('review');
  });
});

describe('threadMatchesIssue', () => {
  it('matches ticket sourceRef and title/identifier', () => {
    expect(
      threadMatchesIssue(
        thread({ id: '1', sourceType: 'ticket', sourceRef: 'ENG-4', title: 'Ship' }),
        issue({ identifier: 'ENG-4', title: 'Ship it' }),
      ),
    ).toBe(true);
    expect(
      threadMatchesIssue(
        thread({ id: '2', sourceType: 'ticket', sourceRef: '#12', title: 'Fix' }),
        issue({ identifier: '#12', title: 'Fix login' }),
      ),
    ).toBe(true);
    expect(
      threadMatchesIssue(
        thread({ id: '3', sourceType: 'branch', sourceRef: 'main', title: 'ENG-4 login' }),
        issue({ identifier: 'ENG-4', title: 'Login' }),
      ),
    ).toBe(true);
    expect(
      threadMatchesIssue(
        thread({ id: '4', sourceType: 'branch', sourceRef: 'main', title: 'Fix login' }),
        issue({ identifier: '#99', title: 'Fix login' }),
      ),
    ).toBe(true);
    expect(
      threadMatchesIssue(
        thread({ id: '5', sourceType: 'branch', sourceRef: 'main', title: 'Other' }),
        issue({ identifier: 'ENG-4', title: 'Ship' }),
      ),
    ).toBe(false);
  });
});

describe('backlogIssues', () => {
  it('hides issues that already have a live thread, not archived ones', () => {
    const issues = [
      issue({ identifier: 'ENG-1', title: 'One' }),
      issue({ identifier: 'ENG-2', title: 'Two' }),
    ];
    const threads = [
      thread({ id: 'live', sourceType: 'ticket', sourceRef: 'ENG-1', title: 'One' }),
      thread({
        id: 'old',
        sourceType: 'ticket',
        sourceRef: 'ENG-2',
        title: 'Two',
        status: 'archived',
      }),
    ];
    expect(backlogIssues(issues, threads).map((i) => i.identifier)).toEqual(['ENG-2']);
  });
});

describe('dedupeBoardIssues / workspace pick', () => {
  it('dedupes Linear-style repeats and keeps GitHub per repo', () => {
    const linear = issue({
      id: 'lin-1',
      identifier: 'ENG-1',
      title: 'One',
      provider: 'linear',
      repoPath: '/a',
    });
    expect(
      dedupeBoardIssues([linear, { ...linear, repoPath: '/a' }]).map((i) => i.identifier),
    ).toEqual(['ENG-1']);
    expect(
      dedupeBoardIssues([
        issue({ identifier: '#1', title: 'A', provider: 'github', repoPath: '/a' }),
        issue({ identifier: '#1', title: 'A', provider: 'github', repoPath: '/b' }),
      ]),
    ).toHaveLength(2);
  });

  it('asks for a workspace pick on Linear when more than one repo is registered', () => {
    expect(issueNeedsWorkspacePick('github', 3)).toBe(false);
    expect(issueNeedsWorkspacePick('linear', 3)).toBe(true);
    expect(issueNeedsWorkspacePick('abletime', 2)).toBe(true);
    expect(isAccountWideIssueSource('linear')).toBe(true);
    expect(isAccountWideIssueSource('abletime')).toBe(true);
    expect(isAccountWideIssueSource('github')).toBe(false);
    expect(issueNeedsWorkspacePick('linear', 1)).toBe(false);
    expect(pickDefaultRepoPath([{ path: '/a' }, { path: '/b' }], '/b')).toBe('/b');
    expect(pickDefaultRepoPath([{ path: '/a' }, { path: '/b' }], '__global__')).toBe('/a');
    expect(
      boardIssueKey(issue({ identifier: '#1', title: 'A', provider: 'github', repoPath: '/a' })),
    ).not.toBe(
      boardIssueKey(issue({ identifier: '#1', title: 'A', provider: 'github', repoPath: '/b' })),
    );
    expect(
      boardIssueKey(issue({ identifier: 'ENG-1', title: 'A', provider: 'linear', repoPath: '/a' })),
    ).toBe(
      boardIssueKey(issue({ identifier: 'ENG-1', title: 'A', provider: 'linear', repoPath: '/b' })),
    );
  });
});

function pr(partial: Partial<BoardPr> & Pick<BoardPr, 'number' | 'title'>): BoardPr {
  return {
    number: partial.number,
    title: partial.title,
    headRefName: partial.headRefName ?? `head-${partial.number}`,
    url: partial.url ?? `https://github.com/acme/app/pull/${partial.number}`,
    isCrossRepository: partial.isCrossRepository ?? false,
    repoPath: partial.repoPath ?? '/repo',
  };
}

describe('threadMatchesPr / reviewPrs', () => {
  it('matches PR sourceRef, prUrl, and head branch', () => {
    expect(
      threadMatchesPr(
        thread({ id: '1', sourceType: 'pr', sourceRef: '9', title: 'Ship' }),
        pr({ number: 9, title: 'Ship' }),
      ),
    ).toBe(true);
    expect(
      threadMatchesPr(
        thread({
          id: '2',
          sourceType: 'ticket',
          sourceRef: 'ENG-1',
          title: 'Ship',
          prUrl: 'https://github.com/acme/app/pull/9/',
        }),
        pr({ number: 9, title: 'Ship' }),
      ),
    ).toBe(true);
    expect(
      threadMatchesPr(
        thread({
          id: '3',
          sourceType: 'branch',
          sourceRef: 'feat/login',
          branchName: 'thread/foo',
          title: 'Login',
        }),
        pr({ number: 4, title: 'Login', headRefName: 'feat/login' }),
      ),
    ).toBe(true);
    expect(
      threadMatchesPr(
        thread({ id: '4', sourceType: 'branch', sourceRef: 'main', title: 'Other' }),
        pr({ number: 9, title: 'Ship' }),
      ),
    ).toBe(false);
    expect(
      threadMatchesPr(
        thread({
          id: '5',
          sourceType: 'ticket',
          sourceRef: 'ENG-1',
          title: 'Ship',
          prUrl: 'https://github.com/acme/app/pull/9',
        }),
        { number: 9, title: 'Ship', url: '', headRefName: '' },
      ),
    ).toBe(true);
  });

  it('shows open PRs without a live thread in Review', () => {
    const prs = [
      pr({ number: 1, title: 'Mine' }),
      pr({ number: 2, title: 'Review me' }),
    ];
    const threads = [
      thread({ id: 'live', sourceType: 'pr', sourceRef: '1', title: 'Mine' }),
      thread({
        id: 'old',
        sourceType: 'pr',
        sourceRef: '2',
        title: 'Review me',
        status: 'archived',
      }),
    ];
    expect(reviewPrs(prs, threads).map((p) => p.number)).toEqual([2]);
  });

  it('dedupes the same PR url across workspaces', () => {
    const a = pr({ number: 8, title: 'Same', repoPath: '/a' });
    const b = { ...a, repoPath: '/b' };
    expect(dedupeBoardPrs([a, b])).toHaveLength(1);
    expect(boardPrKey(a)).toBe(boardPrKey(b));
  });
});

describe('board search and paging', () => {
  it('matches every query token against a haystack', () => {
    expect(tokenizeQuery('  Fix LOGIN  ')).toEqual(['fix', 'login']);
    expect(haystackMatches('#12 Fix login github /repo', ['#12', 'login'])).toBe(true);
    expect(haystackMatches('#12 Fix login', ['linear'])).toBe(false);
  });

  it('indexes issue, PR, and thread fields for search', () => {
    expect(
      haystackMatches(
        issueSearchText(
          issue({ identifier: 'ENG-9', title: 'Pay wall', labels: ['billing'], provider: 'linear', repoPath: '/app' }),
          'app',
        ),
        ['eng-9', 'billing'],
      ),
    ).toBe(true);
    expect(
      haystackMatches(
        prSearchText(pr({ number: 44, title: 'Review queue', headRefName: 'feat/queue' }), 'core'),
        ['#44', 'queue'],
      ),
    ).toBe(true);
    expect(
      haystackMatches(
        threadSearchText(
          thread({ id: 't', title: 'Ship login', agent: 'cursor', sourceRef: 'ENG-9', repoPath: '/app' }),
          'app',
        ),
        ['cursor', 'eng-9'],
      ),
    ).toBe(true);
    expect(haystackMatches(threadSearchText(thread({ id: 'tagged', title: 'Marseille', agent: 'claude', sourceRef: 'main', repoPath: '/app', tags: ['phone-sync'] }), 'app'), ['phone-sync'])).toBe(true);
  });
  it('pages long columns without dropping the remainder count', () => {
    const items = Array.from({ length: 95 }, (_, i) => i);
    expect(visiblePage(items, BOARD_PAGE_SIZE)).toEqual({
      visible: items.slice(0, 40),
      hidden: 55,
    });
    expect(compactPreview('one\n\ntwo   three', 8)).toBe('one two…');
    expect(markdownPreviewSource('**mattlevine/brightsy-ai** has **one open PR**.')).toBe(
      '**mattlevine/brightsy-ai** has **one open PR**.',
    );
    expect(markdownPreviewSource(`${'a'.repeat(50)}\n**bold** stays`, 60)).toBe('a'.repeat(50));
  });
});

describe('latestVisibleMessageText', () => {
  it('prefers the latest live assistant message over earlier turn text', () => {
    expect(
      latestVisibleMessageText(
        [{ role: 'user', text: 'fix the board', ts: '1' }],
        [
          { type: 'text', text: 'I will look at GlobalBoard first.' },
          { type: 'tool', id: '1', name: 'Read', status: 'running' },
          { type: 'text', text: 'Cards now preview the latest message.' },
        ],
      ),
    ).toBe('Cards now preview the latest message.');
  });

  it('falls back to the last persisted user message while the turn has no text yet', () => {
    expect(
      latestVisibleMessageText(
        [{ role: 'user', text: 'Resolve this issue.', ts: '1' }],
        [{ type: 'thinking', text: 'planning…' }],
      ),
    ).toBe('Resolve this issue.');
  });

  it('uses the last text part of a finished agent turn', () => {
    expect(
      latestVisibleMessageText([
        { role: 'user', text: 'fix preview', ts: '1' },
        {
          role: 'agent',
          text: 'I will inspect the board.\n\nDone — cards show the latest message.',
          parts: [
            { type: 'text', text: 'I will inspect the board.' },
            { type: 'text', text: 'Done — cards show the latest message.' },
          ],
          ts: '2',
        },
      ]),
    ).toBe('Done — cards show the latest message.');
  });
});

describe('assembleHomeBoard', () => {
  it('places worktree threads by agent and PR state', () => {
    const snap = assembleHomeBoard({
      pins: [
        pin({ id: 't1', kind: 'ticket', ref: 'ENG-1', title: 'Login', provider: 'linear' }),
      ],
      threads: [
        thread({
          id: 'live',
          sourceType: 'ticket',
          sourceRef: 'ENG-2',
          title: 'Taken',
          status: 'running',
        }),
        thread({
          id: 'review',
          sourceType: 'pr',
          sourceRef: '9',
          title: 'Open review',
          prUrl: 'https://github.com/acme/app/pull/9',
          prState: 'OPEN',
          status: 'idle',
        }),
        thread({
          id: 'merged',
          sourceType: 'pr',
          sourceRef: '10',
          title: 'Landed',
          prUrl: 'https://github.com/acme/app/pull/10',
          prState: 'MERGED',
          status: 'idle',
        }),
        thread({
          id: 'history',
          sourceType: 'pr',
          sourceRef: '11',
          title: 'Old merge',
          prUrl: 'https://github.com/acme/app/pull/11',
          prState: 'MERGED',
          status: 'archived',
        }),
      ],
    });
    expect(snap.columns.backlog).toHaveLength(0);
    expect(snap.columns.new).toHaveLength(1);
    expect(snap.columns.review).toHaveLength(1);
    expect(snap.columns.done).toHaveLength(1);
    expect(snap.columns.done[0] && snap.columns.done[0].kind === 'thread' && snap.columns.done[0].id).toBe('merged');
    expect(snap.totals).toMatchObject({
      backlog: 0,
      new: 1,
      review: 1,
      done: 1,
      tickets: 1,
      prs: 2,
      threads: 3,
    });
  });

  it('filters by query, kind, column, and page limit', () => {
    const threads = [
      thread({ id: 'run', title: 'Pay worker', status: 'running', sourceType: 'ticket' }),
      thread({
        id: 'done',
        title: 'Old pay',
        status: 'idle',
        sourceType: 'branch',
        prUrl: 'https://github.com/acme/app/pull/8',
        prState: 'MERGED',
      }),
      thread({ id: 'other', title: 'Other', status: 'queued', sourceType: 'pr' }),
      thread({ id: 'history', title: 'Archived pay', status: 'archived', sourceType: 'branch' }),
    ];
    const queried = assembleHomeBoard({
      threads,
      query: 'pay',
    });
    expect(queried.columns.backlog).toHaveLength(0);
    expect(queried.columns.new).toHaveLength(1);
    expect(queried.columns.done).toHaveLength(1);

    const ticketsOnly = assembleHomeBoard({
      threads,
      kind: 'tickets',
    });
    expect(ticketsOnly.totals.prs).toBe(0);
    expect(ticketsOnly.columns.new).toHaveLength(1);
    expect(ticketsOnly.columns.review).toHaveLength(0);

    const paged = assembleHomeBoard({
      threads: Array.from({ length: 45 }, (_, i) =>
        thread({ id: `t${i}`, title: `Card ${i}`, status: 'running' }),
      ),
      limit: 10,
    });
    expect(paged.columns.new).toHaveLength(10);
    expect(paged.hidden.new).toBe(35);
    expect(paged.totals.new).toBe(45);

    const col = assembleHomeBoard({
      threads,
      column: 'new',
    });
    expect(col.columns.new).toHaveLength(2);
    expect(col.columns.done).toHaveLength(0);
    expect(col.totals.done).toBe(1);
  });

  it('filters mine vs reviewing using the gh viewer login', () => {
    const threads = [
      thread({
        id: 'mine-pr',
        title: 'My change',
        sourceType: 'ticket',
        prUrl: 'https://github.com/acme/app/pull/1',
        prState: 'OPEN',
        prAuthorLogin: 'matt',
      }),
      thread({
        id: 'review-pr',
        title: 'Their change',
        sourceType: 'pr',
        prUrl: 'https://github.com/acme/app/pull/2',
        prState: 'OPEN',
        prAuthorLogin: 'sam',
      }),
    ];
    const mine = assembleHomeBoard({
      threads,
      ownership: 'mine',
      viewerLogin: 'matt',
    });
    expect(mine.totals.threads).toBe(1);
    expect(mine.columns.review).toHaveLength(1);
    expect(
      mine.columns.review[0] &&
        mine.columns.review[0].kind === 'thread' &&
        mine.columns.review[0].id,
    ).toBe('mine-pr');

    const reviewing = assembleHomeBoard({
      threads,
      ownership: 'reviewing',
      viewerLogin: 'matt',
    });
    expect(reviewing.totals.threads).toBe(1);
    expect(
      reviewing.columns.review[0] &&
        reviewing.columns.review[0].kind === 'thread' &&
        reviewing.columns.review[0].id,
    ).toBe('review-pr');
  });

  it('keeps picker cycle helpers and syncs pin metadata from remotes', () => {
    expect(defaultTicketScope('linear')).toBe('assigned');
    expect(defaultTicketScope('github')).toBe('all');
    expect(issueInTicketScope(
      issue({
        identifier: 'ENG-2',
        title: 'Backlog',
        provider: 'linear',
      }),
      'assigned',
    )).toBe(true);
    expect(issueInTicketScope(
      issue({
        identifier: 'ENG-3',
        title: 'Inbox',
        provider: 'linear',
      }),
      'unassigned',
    )).toBe(true);
    expect(issueInTicketScope(
      issue({
        identifier: 'ENG-4',
        title: 'Taken',
        provider: 'linear',
        assignee: 'Ada',
        assignees: ['Ada'],
      }),
      'unassigned',
    )).toBe(false);
    expect(issueInTicketScope(
      issue({
        identifier: 'ENG-2',
        title: 'Backlog',
        provider: 'linear',
      }),
      'cycle',
    )).toBe(false);
    expect(issueInTicketScope(
      issue({
        identifier: 'ENG-1',
        title: 'Now',
        provider: 'linear',
        cycle: { name: 'Week 34', number: 34, isActive: true },
      }),
      'cycle',
    )).toBe(true);
    const synced = syncBoardPins(
      [pin({ id: 't1', kind: 'ticket', ref: 'ENG-1', title: 'Old', provider: 'linear' })],
      [
        issue({
          identifier: 'ENG-1',
          title: 'Now',
          provider: 'linear',
          cycle: { name: 'Week 34', isActive: true },
        }),
      ],
      [],
    );
    expect(synced[0]).toMatchObject({ title: 'Now', cycle: 'Week 34', remoteState: 'open' });
    expect(backlogPins(synced, []).map((p) => p.ref)).toEqual(['ENG-1']);
  });

  it('emits one card per worktree when several chats share a checkout', () => {
    const snap = assembleHomeBoard({
      threads: [
        thread({
          id: 'a',
          worktreePath: '/wt/login',
          title: 'Tab A',
          updatedAt: '2026-08-02T00:00:00.000Z',
        }),
        thread({
          id: 'b',
          worktreePath: '/wt/login',
          title: 'Tab B',
          updatedAt: '2026-08-03T00:00:00.000Z',
        }),
        thread({
          id: 'c',
          worktreePath: '/wt/other',
          title: 'Other',
        }),
        thread({
          id: 'review-tab',
          worktreePath: '/wt/pr',
          title: 'Review tab',
          prUrl: 'https://github.com/acme/app/pull/1',
          prState: 'OPEN',
        }),
        thread({
          id: 'review-chat',
          worktreePath: '/wt/pr',
          title: 'Plain chat',
        }),
      ],
    });
    expect(snap.totals.threads).toBe(3);
    expect(snap.columns.new.map((c) => c.kind === 'thread' && c.id).sort()).toEqual(
      ['a', 'c'],
    );
    expect(snap.columns.review).toHaveLength(1);
    expect(snap.columns.review[0] && snap.columns.review[0].kind === 'thread' && snap.columns.review[0].id).toBe(
      'review-chat',
    );
    expect(snap.columns.review[0] && snap.columns.review[0].kind === 'thread' && snap.columns.review[0].chatCount).toBe(
      2,
    );
  });

  it('puts every worktree on the board, including sidebar and agent creates', () => {
    const snap = assembleHomeBoard({
      issues: [],
      prs: [],
      threads: [
        thread({
          id: 'sidebar',
          sourceType: 'branch',
          sourceRef: 'main',
          title: 'From sidebar',
          status: 'idle',
        }),
        thread({
          id: 'agent',
          sourceType: 'ticket',
          sourceRef: 'ENG-9',
          title: 'From agent',
          parentThreadId: 'orch-1',
          status: 'queued',
        }),
        thread({
          id: 'adopted',
          sourceType: 'adopt',
          title: 'Adopted wt',
          status: 'running',
        }),
        thread({
          id: 'cowboy',
          sourceType: 'branch',
          cowboy: true,
          title: 'On default branch',
          status: 'idle',
        }),
        thread({
          id: 'orch',
          sourceType: 'orchestration',
          repoPath: '__global__',
          title: 'Coordinator',
          status: 'running',
        }),
      ],
    });
    expect(snap.columns.new.map((c) => c.kind === 'thread' && c.id).sort()).toEqual(
      ['adopted', 'agent', 'cowboy', 'sidebar'],
    );
    expect(snap.columns.review).toHaveLength(0);
    expect(snap.totals.threads).toBe(4);
    expect(
      snap.columns.new.some((c) => c.kind === 'thread' && c.id === 'orch'),
    ).toBe(false);
  });

  it('reuses a live ticket, PR, or named branch — not a default-branch create', () => {
    const live = [
      thread({
        id: 'ticket',
        sourceType: 'ticket',
        sourceRef: 'ENG-4',
        title: 'Ship',
        repoPath: '/repo',
      }),
      thread({
        id: 'pr',
        sourceType: 'pr',
        sourceRef: '9',
        title: 'Fix',
        repoPath: '/repo',
      }),
      thread({
        id: 'named',
        sourceType: 'branch',
        sourceRef: 'feat/login',
        branchName: 'thread/limon',
        repoPath: '/repo',
      }),
      thread({
        id: 'from-default',
        sourceType: 'branch',
        sourceRef: 'main',
        branchName: 'thread/other',
        repoPath: '/repo',
      }),
      thread({
        id: 'cowboy',
        sourceType: 'branch',
        sourceRef: 'main',
        branchName: 'main',
        cowboy: true,
        repoPath: '/repo',
      }),
    ];
    expect(
      findLiveThreadForCreate(
        { sourceType: 'ticket', sourceRef: 'ENG-4', repoPath: '/repo' },
        live,
      )?.id,
    ).toBe('ticket');
    expect(
      findLiveThreadForCreate(
        { sourceType: 'pr', sourceRef: '9', repoPath: '/repo' },
        live,
      )?.id,
    ).toBe('pr');
    expect(
      findLiveThreadForCreate(
        { sourceType: 'branch', sourceRef: 'feat/login', repoPath: '/repo' },
        live,
      )?.id,
    ).toBe('named');
    expect(
      findLiveThreadForCreate(
        { sourceType: 'branch', sourceRef: 'default', repoPath: '/repo' },
        live,
      ),
    ).toBeUndefined();
    expect(
      findLiveThreadForCreate(
        { sourceType: 'branch', sourceRef: 'main', repoPath: '/repo' },
        live,
      ),
    ).toBeUndefined();
    expect(
      findLiveThreadForCreate(
        { sourceType: 'branch', sourceRef: 'default', repoPath: '/repo', cowboy: true },
        live,
      )?.id,
    ).toBe('cowboy');
    expect(
      findLiveThreadForCreate(
        { sourceType: 'ticket', sourceRef: 'ENG-4', repoPath: '/other' },
        live,
      ),
    ).toBeUndefined();
    expect(
      findLiveThreadForCreate(
        { sourceType: 'pr', sourceRef: '9', repoPath: '/repo' },
        [
          thread({
            id: 'from-branch',
            sourceType: 'branch',
            sourceRef: 'feat/login',
            branchName: 'thread/limon',
            prUrl: 'https://github.com/acme/app/pull/9',
            repoPath: '/repo',
          }),
        ],
      )?.id,
    ).toBe('from-branch');
    expect(
      findLiveThreadForCreate(
        {
          sourceType: 'pr',
          sourceRef: '9',
          repoPath: '/repo',
          headRefName: 'feat/login',
        },
        [
          thread({
            id: 'named-only',
            sourceType: 'branch',
            sourceRef: 'feat/login',
            branchName: 'thread/limon',
            repoPath: '/repo',
          }),
        ],
      )?.id,
    ).toBe('named-only');
    expect(
      findLiveThreadForCreateSource(
        { kind: 'branch', ref: 'feat/login', repoPath: '/repo' },
        [
          thread({
            id: 'pr-wt',
            sourceType: 'pr',
            sourceRef: '9',
            branchName: 'thread/other',
            repoPath: '/repo',
          }),
        ],
        [
          {
            number: 9,
            title: 'Login',
            url: 'https://github.com/acme/app/pull/9',
            headRefName: 'feat/login',
          },
        ],
      )?.id,
    ).toBe('pr-wt');
  });

  it('resolves Start refs to the matching ticket or PR', () => {
    const issues = [
      issue({ identifier: '#12', title: 'A', repoPath: '/a', provider: 'github' }),
      issue({ identifier: '#12', title: 'B', repoPath: '/b', provider: 'github' }),
    ];
    expect(findBoardIssue(issues, '12', '/b')?.title).toBe('B');
    expect(findBoardIssue(issues, '#12', '/a')?.title).toBe('A');
    const prs = [
      pr({ number: 4, title: 'One', repoPath: '/a' }),
      pr({ number: 4, title: 'Two', repoPath: '/b', url: 'https://github.com/acme/b/pull/4' }),
    ];
    expect(findBoardPr(prs, '#4', '/b')?.title).toBe('Two');
  });
});

describe('listNeedsYouChats', () => {
  it('lists every blocked chat across projects, newest first', () => {
    const rows = listNeedsYouChats([
      thread({
        id: 'old',
        title: 'API question',
        repoPath: '/repos/alpha',
        worktreePath: '/wt/old',
        agentBlock: {
          source: 'ask_user',
          reason: 'Asked the user: Which API?',
          at: '2026-11-01T00:00:00.000Z',
          onScreen: true,
          questions: [{ question: 'Which API?', options: [{ label: 'REST' }, { label: 'GraphQL' }] }],
        },
      }),
      thread({
        id: 'new',
        title: 'Allow edit',
        repoPath: '/repos/beta',
        worktreePath: '/wt/new',
        status: 'running',
        agentBlock: {
          source: 'permission',
          reason: 'Allow the edit?',
          at: '2026-11-02T00:00:00.000Z',
          permission: {
            id: 'perm-1',
            title: 'Edit file',
            detail: 'Write README.md',
            allowSession: true,
          },
        },
      }),
      thread({
        id: 'clear',
        title: 'Working',
        repoPath: '/repos/alpha',
      }),
    ]);
    expect(rows.map((row) => row.thread.id)).toEqual(['new', 'old']);
    expect(rows[0]).toMatchObject({
      reason: 'Allow the edit?',
      source: 'permission',
      answer: { kind: 'permission', permission: { id: 'perm-1', title: 'Edit file' } },
    });
    expect(rows[1]?.answer).toMatchObject({
      kind: 'ask',
      questions: [{ question: 'Which API?', options: [{ label: 'REST' }, { label: 'GraphQL' }] }],
    });
  });

  it('keeps each blocked sibling and drops chats that are not waiting', () => {
    const rows = listNeedsYouChats([
      thread({
        id: 'perm',
        worktreePath: '/wt/same',
        status: 'running',
        agentBlock: {
          source: 'permission',
          reason: 'Allow the edit?',
          at: '2026-11-02T00:00:00.000Z',
          permission: {
            id: 'perm-2',
            title: 'Edit file',
            detail: '',
            allowSession: false,
          },
        },
      }),
      thread({
        id: 'ask',
        worktreePath: '/wt/same',
        agentBlock: {
          source: 'ask_user',
          reason: 'Asked the user: Which API?',
          at: '2026-11-03T00:00:00.000Z',
          onScreen: true,
          questions: [{ question: 'Which API?', options: [{ label: 'REST' }] }],
        },
      }),
      thread({
        id: 'inflight',
        status: 'running',
        agentBlock: {
          source: 'ask_user',
          reason: 'Asked the user: Hidden?',
          at: '2026-11-04T00:00:00.000Z',
        },
      }),
      thread({
        id: 'skipped',
        agentBlock: {
          source: 'ask_user',
          reason: 'Asked the user: Which API?',
          at: '2026-11-04T00:00:00.000Z',
          questionSignature: 'sig',
        },
        dismissedQuestionSignature: 'sig',
      }),
      thread({
        id: 'orch',
        sourceType: 'orchestration',
        repoPath: '/repos/alpha',
        agentBlock: {
          source: 'reported',
          reason: 'Need a token',
          at: '2026-11-05T00:00:00.000Z',
        },
      }),
      thread({
        id: 'notified',
        agentBlock: {
          source: 'reported',
          reason: 'Need a Linear token',
          at: '2026-11-05T00:00:00.000Z',
        },
      }),
      thread({
        id: 'archived',
        status: 'archived',
        agentBlock: {
          source: 'reported',
          reason: 'Old',
          at: '2026-11-05T00:00:00.000Z',
        },
      }),
      thread({
        id: 'errored',
        status: 'error',
        agentBlock: {
          source: 'reported',
          reason: 'Broke',
          at: '2026-11-05T00:00:00.000Z',
        },
      }),
    ]);
    expect(rows.map((row) => row.thread.id)).toEqual(['ask', 'perm']);
  });
});

describe('needsYouReviewChatId', () => {
  const pr = { repoPath: '/repos/sideboard', number: 12, title: 'Fix login', url: 'https://github.com/acme/app/pull/12' };
  const row = (id: string, patch: Partial<Thread> = {}) =>
    thread({ id, repoPath: pr.repoPath, sourceType: 'pr', sourceRef: '12', title: pr.title, prUrl: pr.url, ...patch });

  it('opens the live checkout and skips another repo', () => {
    expect(needsYouReviewChatId(pr, [row('other', { repoPath: '/repos/other' }), row('live')])).toBe('live');
  });

  it('keeps a live hint and drops an archived one', () => {
    expect(needsYouReviewChatId({ ...pr, chatId: 'hinted' }, [
      thread({ id: 'hinted', repoPath: pr.repoPath, sourceType: 'branch', sourceRef: 'wip' }),
    ])).toBe('hinted');
    expect(needsYouReviewChatId({ ...pr, chatId: 'gone' }, [row('gone', { status: 'archived' })])).toBeUndefined();
  });
});
