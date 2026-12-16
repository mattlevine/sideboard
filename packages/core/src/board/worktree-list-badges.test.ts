import { describe, expect, it } from 'vitest';
import type { Thread } from '../types/thread.js';
import {
  classifyWorktreeListBadges,
  reviewLabelForRepo,
} from './worktree-list-badges.js';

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

describe('classifyWorktreeListBadges', () => {
  it('badges new and merged, and leaves a closed PR unlabeled', () => {
    expect(
      classifyWorktreeListBadges([thread({ id: 'wip', sourceType: 'ticket' })], 'matt').map(
        (badge) => badge.id,
      ),
    ).toEqual(['new']);
    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'done',
            prUrl: 'https://github.com/acme/app/pull/10',
            prState: 'MERGED',
            prAuthorLogin: 'matt',
          }),
        ],
        'matt',
      ).map((badge) => badge.id),
    ).toEqual(['merged']);
    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'shut',
            prUrl: 'https://github.com/acme/app/pull/11',
            prState: 'CLOSED',
            prAuthorLogin: 'matt',
          }),
        ],
        'matt',
      ),
    ).toEqual([]);
  });

  it('badges your draft, and calls a published PR Open until it is in review', () => {
    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'd',
            prUrl: 'https://github.com/acme/app/pull/1',
            prState: 'OPEN',
            prIsDraft: true,
            prAuthorLogin: 'matt',
          }),
        ],
        'matt',
      ).map((badge) => badge.id),
    ).toEqual(['draft']);
    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'mine',
            prUrl: 'https://github.com/acme/app/pull/6',
            prState: 'OPEN',
            prAuthorLogin: 'matt',
          }),
        ],
        'matt',
        'eng-review',
      ).map((badge) => badge.id),
    ).toEqual(['open']);
  });

  it('says Open, not Pending or Review, before the viewer login loads', () => {
    const open = { prUrl: 'https://github.com/acme/app/pull/5', prState: 'OPEN' as const };
    expect(
      classifyWorktreeListBadges([thread({ id: 'theirs', sourceType: 'pr', ...open, prAuthorLogin: 'sam', prReviewerLogins: ['matt'] })], '')
        .map((b) => b.id),
    ).toEqual(['open']);
    expect(classifyWorktreeListBadges([thread({ id: 'mine', ...open, prAuthorLogin: 'matt' })], '').map((b) => b.id)).toEqual(['open']);
  });

  it('says Review only when the viewer\'s review is requested', () => {
    const open = { sourceType: 'pr' as const, prUrl: 'https://github.com/acme/app/pull/5', prState: 'OPEN' as const, prAuthorLogin: 'sam' };
    // Requested by name.
    expect(classifyWorktreeListBadges([thread({ id: 'asked', ...open, prReviewerLogins: ['Lee', 'Matt'] })], 'matt').map((b) => b.id)).toEqual(['review']);
    // Sam's PR that requested only Lee is not Matt's to review: Open, not Review.
    expect(classifyWorktreeListBadges([thread({ id: 'lee', ...open, prReviewerLogins: ['lee'] })], 'matt').map((b) => b.id)).toEqual(['open']);
    // A checkout of someone else's PR with no request is Open too.
    expect(classifyWorktreeListBadges([thread({ id: 'none', ...open })], 'matt').map((b) => b.id)).toEqual(['open']);
    // Requested through a team: the review-requested:@me snapshot lists it.
    expect(
      classifyWorktreeListBadges([thread({ id: 'team', ...open, prReviewerLogins: [] })], 'matt', '', { reviewRequested: true }).map((b) => b.id),
    ).toEqual(['review']);
    // Their draft is a draft either way.
    expect(classifyWorktreeListBadges([thread({ id: 'd', ...open, prIsDraft: true, prReviewerLogins: ['matt'] })], 'matt').map((b) => b.id)).toEqual(['draft']);
  });

  it('says Pending only when the viewer is the author', () => {
    const open = { prUrl: 'https://github.com/acme/app/pull/6', prState: 'OPEN' as const };
    expect(classifyWorktreeListBadges([thread({ id: 'mine', ...open, prAuthorLogin: 'Matt' })], 'matt').map((b) => b.id)).toEqual(['pending']);
    // An unknown author is not the viewer: Open, not Pending.
    expect(classifyWorktreeListBadges([thread({ id: 'unknown', ...open, prAuthorLogin: null })], 'matt').map((b) => b.id)).toEqual(['open']);
    expect(classifyWorktreeListBadges([thread({ id: 'sam', ...open, prAuthorLogin: 'sam' })], 'matt').map((b) => b.id)).toEqual(['open']);
  });

  it('shows pending for your PR once it is in review', () => {
    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'mine',
            prUrl: 'https://github.com/acme/app/pull/4',
            prState: 'OPEN',
            prAuthorLogin: 'matt',
            prLabels: ['eng-review'],
          }),
        ],
        'matt',
        'eng-review',
      ).map((b) => b.id),
    ).toEqual(['pending']);
    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'published',
            prUrl: 'https://github.com/acme/app/pull/6',
            prState: 'OPEN',
            prAuthorLogin: 'matt',
          }),
        ],
        'matt',
      ).map((b) => b.id),
    ).toEqual(['pending']);
    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'design',
            prUrl: 'https://github.com/acme/app/pull/12',
            prState: 'OPEN',
            prAuthorLogin: 'matt',
            prLabels: ['design-review'],
          }),
        ],
        'matt',
        'design-review',
      ).map((b) => b.id),
    ).toEqual(['pending']);
  });

  it('badges an approved open PR as approved, ahead of pending and review', () => {
    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'mine',
            prUrl: 'https://github.com/acme/app/pull/8',
            prState: 'OPEN',
            prAuthorLogin: 'matt',
            prLabels: ['eng-review'],
            prReviewDecision: 'APPROVED',
          }),
        ],
        'matt',
        'eng-review',
      ).map((badge) => badge.id),
    ).toEqual(['approved']);
    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'theirs',
            sourceType: 'pr',
            prUrl: 'https://github.com/acme/app/pull/9',
            prState: 'OPEN',
            prAuthorLogin: 'sam',
            prReviewDecision: 'APPROVED',
          }),
        ],
        'matt',
      ).map((badge) => badge.id),
    ).toEqual(['approved']);
  });

  it('says merge conflicts in the one label, never as a dot', () => {
    const conflicting = classifyWorktreeListBadges(
      [
        thread({
          id: 'mine',
          prUrl: 'https://github.com/acme/app/pull/8',
          prState: 'OPEN',
          prAuthorLogin: 'matt',
          prReviewDecision: 'APPROVED',
          prMergeable: 'CONFLICTING',
        }),
      ],
      'matt',
    );
    expect(conflicting).toEqual([
      { id: 'conflicts', label: 'Conflicts', title: 'Merge conflicts with the base branch', mod: 'is-conflicts' },
    ]);
    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'behind',
            prUrl: 'https://github.com/acme/app/pull/9',
            prState: 'OPEN',
            prAuthorLogin: 'matt',
            prMergeStateStatus: 'BEHIND',
          }),
        ],
        'matt',
      ).map((badge) => badge.id),
    ).toEqual(['pending']);
    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'queued',
            prUrl: 'https://github.com/acme/app/pull/10',
            prState: 'OPEN',
            prAuthorLogin: 'matt',
            prMergeable: 'CONFLICTING',
            prIsInMergeQueue: true,
          }),
        ],
        'matt',
      ).map((badge) => badge.id),
    ).toEqual(['pending']);
  });

  it('says CI failing and changes requested in the label, CI first', () => {
    const failing = classifyWorktreeListBadges(
      [
        thread({
          id: 'ci',
          prUrl: 'https://github.com/acme/app/pull/12',
          prState: 'OPEN',
          prAuthorLogin: 'matt',
          prReviewDecision: 'APPROVED',
          prChecksFailed: true,
          prMergeable: 'CONFLICTING',
        }),
      ],
      'matt',
    );
    expect(failing).toEqual([
      { id: 'ci_failing', label: 'CI failing', title: 'CI is failing · also merge conflicts', mod: 'is-ci_failing' },
    ]);

    // A merge state is not CI evidence: UNSTABLE (or BLOCKED while approved) without a failed check stays Approved.
    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'unstable',
            prUrl: 'https://github.com/acme/app/pull/13',
            prState: 'OPEN',
            prAuthorLogin: 'matt',
            prReviewDecision: 'APPROVED',
            prMergeStateStatus: 'UNSTABLE',
          }),
        ],
        'matt',
      ).map((badge) => badge.id),
    ).toEqual(['approved']);

    for (const author of ['matt', 'sam']) {
      expect(
        classifyWorktreeListBadges(
          [
            thread({
              id: 'changes',
              prUrl: 'https://github.com/acme/app/pull/14',
              prState: 'OPEN',
              prAuthorLogin: author,
              prReviewDecision: 'CHANGES_REQUESTED',
              prLabels: ['eng-review'],
            }),
          ],
          'matt',
          'eng-review',
        ).map((badge) => badge.label),
      ).toEqual(['Changes requested']);
    }

    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'both',
            prUrl: 'https://github.com/acme/app/pull/15',
            prState: 'OPEN',
            prAuthorLogin: 'matt',
            prReviewDecision: 'CHANGES_REQUESTED',
            prChecksFailed: true,
            prLabels: ['eng-review'],
          }),
        ],
        'matt',
        'eng-review',
      )[0],
    ).toMatchObject({ id: 'ci_failing', title: 'CI is failing · also changes requested' });

    // CI failing does not say whose it is, so it shows before the viewer login loads.
    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'no-login',
            prUrl: 'https://github.com/acme/app/pull/16',
            prState: 'OPEN',
            prAuthorLogin: 'matt',
            prChecksFailed: true,
            prMergeable: 'CONFLICTING',
          }),
        ],
        '',
        'eng-review',
      ).map((badge) => badge.id),
    ).toEqual(['ci_failing']);

    // Someone else's red build is CI failing too, not Review.
    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'theirs-red',
            sourceType: 'pr',
            prUrl: 'https://github.com/acme/app/pull/18',
            prState: 'OPEN',
            prAuthorLogin: 'sam',
            prChecksFailed: true,
          }),
        ],
        'matt',
      ).map((badge) => badge.id),
    ).toEqual(['ci_failing']);

    expect(
      classifyWorktreeListBadges(
        [
          thread({
            id: 'queued',
            prUrl: 'https://github.com/acme/app/pull/17',
            prState: 'OPEN',
            prAuthorLogin: 'matt',
            prReviewDecision: 'APPROVED',
            prChecksFailed: true,
            prIsInMergeQueue: true,
          }),
        ],
        'matt',
      ).map((badge) => badge.id),
    ).toEqual(['approved']);
  });

  it('badges a closed-unmerged PR Closed only when the sidebar asks', () => {
    const closed = thread({
      id: 'shut',
      prUrl: 'https://github.com/acme/app/pull/11',
      prState: 'CLOSED',
      prAuthorLogin: 'matt',
    });
    // Board card and phone: unchanged, no pill.
    expect(classifyWorktreeListBadges([closed], 'matt')).toEqual([]);
    // Left sidebar: its own muted state, not Merged.
    expect(classifyWorktreeListBadges([closed], 'matt', '', { closed: true })).toEqual([
      { id: 'closed', label: 'Closed', title: 'Closed without merging', mod: 'is-closed' },
    ]);
    // Lowercase state, someone else's PR, and no viewer login still read as closed.
    expect(
      classifyWorktreeListBadges(
        [{ ...closed, prState: 'closed', prAuthorLogin: 'alex' }],
        '',
        '',
        { closed: true },
      ).map((badge) => badge.id),
    ).toEqual(['closed']);
    // No PR URL is New, not Closed.
    expect(
      classifyWorktreeListBadges([{ ...closed, prUrl: null }], 'matt', '', { closed: true }).map(
        (badge) => badge.id,
      ),
    ).toEqual(['new']);
  });

  it('gives a merged or reopened PR its normal pill, not Closed', () => {
    const base = thread({
      id: 'pr',
      prUrl: 'https://github.com/acme/app/pull/11',
      prState: 'CLOSED',
      prAuthorLogin: 'matt',
    });
    const sidebar = (state: string, extra: Partial<Thread> = {}) =>
      classifyWorktreeListBadges([{ ...base, prState: state, ...extra }], 'matt', '', {
        closed: true,
      }).map((badge) => badge.id);
    expect(sidebar('MERGED')).toEqual(['merged']);
    expect(sidebar('OPEN')).toEqual(['pending']);
    expect(sidebar('OPEN', { prIsDraft: true })).toEqual(['draft']);
    expect(sidebar('OPEN', { prReviewDecision: 'APPROVED' })).toEqual(['approved']);
    // An open PR on another chat in the same checkout outranks the closed one.
    expect(
      classifyWorktreeListBadges(
        [
          base,
          thread({
            id: 'next',
            prUrl: 'https://github.com/acme/app/pull/12',
            prState: 'OPEN',
            prAuthorLogin: 'matt',
          }),
        ],
        'matt',
        '',
        { closed: true },
      ).map((badge) => badge.id),
    ).toEqual(['pending']);
  });

  it('does not badge cowboy worktrees', () => {
    expect(
      classifyWorktreeListBadges([thread({ id: 'cow', cowboy: true })], 'matt'),
    ).toEqual([]);
  });

  it('resolves the project ready-for-review label for a worktree path', () => {
    expect(
      reviewLabelForRepo(
        { '/Users/me/app': 'eng-review' },
        '/Users/me/app/worktrees/ajax',
      ),
    ).toBe('eng-review');
    expect(reviewLabelForRepo({ '/Users/me/app': 'eng-review' }, '/Users/me/other')).toBe(
      '',
    );
  });
});
