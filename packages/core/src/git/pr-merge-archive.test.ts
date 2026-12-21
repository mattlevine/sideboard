import { describe, expect, it } from 'vitest';
import {
  normalizePrState,
  prOwnerForSync,
  shouldAutoArchiveOnPrMerge,
  shouldPersistFetchedPrMeta,
  shouldStopRunOnPrRetarget,
  threadPrChecksFailedPatch,
  threadPrMetaPatch,
} from './pr-merge-archive.js';

describe('normalizePrState', () => {
  it('uppercases and trims', () => {
    expect(normalizePrState(' merged ')).toBe('MERGED');
    expect(normalizePrState(null)).toBe('');
  });
});

describe('shouldStopRunOnPrRetarget', () => {
  it('stops when the connected PR number changes', () => {
    expect(
      shouldStopRunOnPrRetarget(
        'https://github.com/acme/app/pull/9',
        'https://github.com/acme/app/pull/22',
      ),
    ).toBe(true);
  });

  it('does not stop on first connect or same-PR lifecycle', () => {
    expect(shouldStopRunOnPrRetarget(null, 'https://github.com/acme/app/pull/9')).toBe(
      false,
    );
    expect(
      shouldStopRunOnPrRetarget(
        'https://github.com/acme/app/pull/9',
        'https://github.com/acme/app/pull/9/',
      ),
    ).toBe(false);
  });
});

describe('shouldAutoArchiveOnPrMerge', () => {
  const base = {
    previousPrState: 'OPEN' as string | null,
    nextPrState: 'MERGED',
    threadStatus: 'idle' as const,
    autoArchiveEnabled: true,
    isGlobal: false,
  };

  it('archives on first transition to MERGED', () => {
    expect(shouldAutoArchiveOnPrMerge(base)).toBe(true);
    expect(
      shouldAutoArchiveOnPrMerge({ ...base, previousPrState: null }),
    ).toBe(true);
  });

  it('does not re-archive when already MERGED', () => {
    expect(
      shouldAutoArchiveOnPrMerge({ ...base, previousPrState: 'MERGED' }),
    ).toBe(false);
  });

  it('respects restore skip flag (Conductor unarchive guard)', () => {
    expect(
      shouldAutoArchiveOnPrMerge({ ...base, skipAutoArchiveOnMerge: true }),
    ).toBe(false);
  });

  it('respects setting off, archived, and global', () => {
    expect(
      shouldAutoArchiveOnPrMerge({ ...base, autoArchiveEnabled: false }),
    ).toBe(false);
    expect(
      shouldAutoArchiveOnPrMerge({ ...base, threadStatus: 'archived' }),
    ).toBe(false);
    expect(shouldAutoArchiveOnPrMerge({ ...base, isGlobal: true })).toBe(false);
  });
});

describe('threadPrMetaPatch', () => {
  const base = {
    prUrl: 'https://github.com/acme/app/pull/9',
    prTitle: 'Old',
    prState: 'OPEN',
    prIsDraft: true,
    prAuthorLogin: 'sam',
    prReviewerLogins: ['matt'],
    skipAutoArchiveOnMerge: false,
  };

  it('follows a newly connected PR URL and lifecycle', () => {
    expect(
      threadPrMetaPatch(base, {
        url: 'https://github.com/acme/app/pull/22',
        title: 'New work',
        state: 'OPEN',
        isDraft: false,
        authorLogin: 'sam',
        reviewerLogins: ['matt'],
      }),
    ).toEqual({
      prUrl: 'https://github.com/acme/app/pull/22',
      prTitle: 'New work',
      prIsDraft: false,
    });
  });

  it('clears the restore skip flag when the PR is open again', () => {
    expect(
      threadPrMetaPatch(
        { ...base, skipAutoArchiveOnMerge: true, prState: 'MERGED' },
        {
          url: base.prUrl,
          title: base.prTitle,
          state: 'OPEN',
          isDraft: true,
          authorLogin: 'sam',
          reviewerLogins: ['matt'],
        },
      ),
    ).toMatchObject({
      prState: 'OPEN',
      skipAutoArchiveOnMerge: false,
    });
  });

  it('persists review decision, mergeability, labels, and check heuristic', () => {
    expect(
      threadPrMetaPatch(base, {
        url: base.prUrl,
        title: base.prTitle,
        state: 'OPEN',
        isDraft: false,
        authorLogin: 'sam',
        reviewerLogins: ['matt'],
        reviewDecision: 'CHANGES_REQUESTED',
        mergeable: 'CONFLICTING',
        mergeStateStatus: 'DIRTY',
        isInMergeQueue: false,
        labels: ['eng-review'],
      }),
    ).toMatchObject({
      prIsDraft: false,
      prReviewDecision: 'CHANGES_REQUESTED',
      prMergeable: 'CONFLICTING',
      prMergeStateStatus: 'DIRTY',
      prLabels: ['eng-review'],
    });
  });
});

describe('threadPrChecksFailedPatch', () => {
  it('writes only when the flag changes', () => {
    expect(threadPrChecksFailedPatch({}, true)).toEqual({ prChecksFailed: true });
    expect(threadPrChecksFailedPatch({ prChecksFailed: true }, true)).toEqual({});
    expect(threadPrChecksFailedPatch({ prChecksFailed: true }, false)).toEqual({
      prChecksFailed: false,
    });
  });
});

describe('shouldPersistFetchedPrMeta', () => {
  it('persists only the current-head PR when head lookup succeeded', () => {
    expect(
      shouldPersistFetchedPrMeta({
        metaUrl: 'https://github.com/acme/app/pull/9',
        livePrUrl: 'https://github.com/acme/app/pull/22',
        headPrUrl: 'https://github.com/acme/app/pull/22',
      }),
    ).toBe(false);
    expect(
      shouldPersistFetchedPrMeta({
        metaUrl: 'https://github.com/acme/app/pull/22/',
        livePrUrl: 'https://github.com/acme/app/pull/9',
        headPrUrl: 'https://github.com/acme/app/pull/22',
      }),
    ).toBe(true);
  });

  it('does not persist a fallback selector that disagrees with live prUrl', () => {
    expect(
      shouldPersistFetchedPrMeta({
        metaUrl: 'https://github.com/acme/app/pull/9',
        livePrUrl: 'https://github.com/acme/app/pull/22',
        headPrUrl: null,
      }),
    ).toBe(false);
  });

  it('allows first discovery when nothing is persisted yet', () => {
    expect(
      shouldPersistFetchedPrMeta({
        metaUrl: 'https://github.com/acme/app/pull/22',
        livePrUrl: null,
        headPrUrl: null,
      }),
    ).toBe(true);
  });
});

describe('prOwnerForSync', () => {
  const URL = 'https://github.com/acme/app/pull/7';
  const t = (id: string, createdAt: string, over: Record<string, unknown> = {}) =>
    ({ id, title: id, status: 'idle', createdAt, prUrl: null, messages: [], ...over }) as never;

  it('a new PR on the checkout belongs to the chat whose turn printed its URL', () => {
    const worker = t('worker', '2026-12-01T00:00:00.000Z');
    const tab = t('tab', '2026-12-01T00:05:00.000Z', {
      messages: [{ role: 'agent', text: `Opened ${URL} as a draft.`, ts: '2026-12-01T00:06:00.000Z' }],
    });
    expect(prOwnerForSync([worker, tab], URL, worker)).toBe('tab');
  });

  it('with no mention, the chat that synced it, unless that is a review chat', () => {
    const worker = t('worker', '2026-12-01T00:00:00.000Z');
    const review = t('review', '2026-12-01T00:01:00.000Z', { title: 'Review' });
    expect(prOwnerForSync([worker, review], URL, worker)).toBe('worker');
    expect(prOwnerForSync([worker, review], URL, review)).toBeNull();
  });

  it('after an archived owner hands off to the worker, a Review chat that mentions the URL does not take over', () => {
    const base = { prUrl: URL, prOwnerThreadId: 'lander' };
    const lander = t('lander', '2026-12-01T00:05:00.000Z', { ...base, status: 'archived' });
    const worker = t('worker', '2026-12-01T00:00:00.000Z', base);
    const review = t('review', '2026-12-01T00:06:00.000Z', {
      ...base,
      title: 'Review',
      messages: [{ role: 'agent', text: `Reviewed ${URL}.`, ts: '2026-12-01T00:07:00.000Z' }],
    });
    expect(prOwnerForSync([worker, lander, review], URL, review)).toBe('worker');
  });

  it('never moves a recorded live owner because another chat mentions the URL', () => {
    const base = { prUrl: URL, prOwnerThreadId: 'tab' };
    const worker = t('worker', '2026-12-01T00:00:00.000Z', {
      ...base,
      messages: [{ role: 'agent', text: `See ${URL}`, ts: '2026-12-01T00:09:00.000Z' }],
    });
    const tab = t('tab', '2026-12-01T00:05:00.000Z', base);
    expect(prOwnerForSync([worker, tab], URL, worker)).toBe('tab');
  });

  it('never infers a review chat from its transcript while a non-review chat is on the checkout', () => {
    const worker = t('worker', '2026-12-01T00:00:00.000Z');
    const review = t('review', '2026-12-01T00:06:00.000Z', {
      title: 'Review',
      messages: [{ role: 'agent', text: `Reviewed ${URL}.`, ts: '2026-12-01T00:07:00.000Z' }],
    });
    expect(prOwnerForSync([worker, review], URL, worker)).toBe('worker');
  });

  it('keeps an owner already recorded on a chat that carries the PR', () => {
    const lander = t('lander', '2026-12-01T00:05:00.000Z', { prUrl: URL, prOwnerThreadId: 'lander' });
    const worker = t('worker', '2026-12-01T00:00:00.000Z');
    expect(prOwnerForSync([worker, lander], URL, worker)).toBe('lander');
  });
});

describe('threadPrMetaPatch: the failed flag belongs to the SHA it was read on', () => {
  const meta = {
    url: 'https://github.com/acme/app/pull/7',
    title: 'x',
    state: 'OPEN',
    isDraft: false,
    reviewDecision: null,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'UNSTABLE',
    isInMergeQueue: false,
    labels: [],
  };
  const thread = {
    prUrl: meta.url,
    prTitle: 'x',
    prState: 'OPEN',
    prMergeStateStatus: 'UNSTABLE',
    prMergeable: 'MERGEABLE',
    prChecksFailed: true,
    prHeadSha: 'aaa',
  } as never;

  it('a new head commit is not failed until its own checks are read', () => {
    const patch = threadPrMetaPatch(thread, { ...meta, headSha: 'bbb' });
    expect(patch.prChecksFailed).toBe(false);
    // Still B, checks not read yet, still UNSTABLE (pending): not failed.
    const after = { ...(thread as object), ...patch } as never;
    expect(threadPrMetaPatch(after, { ...meta, headSha: 'bbb' }).prChecksFailed).toBeUndefined();
  });

  it('the same head commit keeps its failure', () => {
    expect(threadPrMetaPatch(thread, { ...meta, headSha: 'aaa' }).prChecksFailed).toBeUndefined();
  });
});

describe('threadPrMetaPatch: running checks are not CI failing', () => {
  const meta = {
    url: 'https://github.com/acme/app/pull/8',
    title: 'x',
    state: 'OPEN',
    isDraft: false,
    reviewDecision: null,
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'UNSTABLE',
    isInMergeQueue: false,
    labels: [],
    headSha: 'ccc',
  };
  const fresh = { prUrl: meta.url, prTitle: 'x', prState: 'OPEN' } as never;

  it('UNSTABLE with checks still running: not failed (first sync of a head)', () => {
    expect(threadPrMetaPatch(fresh, { ...meta, checksFailed: false }).prChecksFailed).toBeUndefined();
  });

  it('UNSTABLE with no check verdict: the merge state alone never sets failed', () => {
    expect(threadPrMetaPatch(fresh, meta).prChecksFailed).toBeUndefined();
  });

  it('BLOCKED + APPROVED with checks still running: not failed', () => {
    const blocked = { ...meta, mergeStateStatus: 'BLOCKED', reviewDecision: 'APPROVED' };
    expect(threadPrMetaPatch(fresh, { ...blocked, checksFailed: false }).prChecksFailed).toBeUndefined();
    expect(threadPrMetaPatch(fresh, blocked).prChecksFailed).toBeUndefined();
  });

  it('UNSTABLE with a failed check: failed, keyed to that head', () => {
    expect(threadPrMetaPatch(fresh, { ...meta, checksFailed: true })).toMatchObject({
      prChecksFailed: true,
      prHeadSha: 'ccc',
    });
  });

  it('a re-run on the same head clears the old failure while it runs', () => {
    const failed = { ...(fresh as object), prChecksFailed: true, prHeadSha: 'ccc' } as never;
    expect(threadPrMetaPatch(failed, { ...meta, checksFailed: false }).prChecksFailed).toBe(false);
  });

  it('a new head clears the old head failure', () => {
    const failed = { ...(fresh as object), prChecksFailed: true, prHeadSha: 'aaa' } as never;
    expect(threadPrMetaPatch(failed, { ...meta, checksFailed: false }).prChecksFailed).toBe(false);
    expect(threadPrMetaPatch(failed, meta).prChecksFailed).toBe(false);
  });
});
