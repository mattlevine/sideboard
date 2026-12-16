import { describe, expect, it } from 'vitest';
import type { PrCheckRun } from '@sideboard-ai/core';
import {
  checkStatusLabel,
  classifyMergeIssue,
  formatReviewDecision,
  hasBranchBehindChecks,
  hasMergeConflictChecks,
  isPrApproved,
  prPillLabel,
  prPillTone,
  checksFromRuns,
  checksTabShortLabel,
  summarizeChecks,
} from './pr-format';

describe('formatReviewDecision', () => {
  it('maps GitHub reviewDecision values', () => {
    expect(formatReviewDecision('REVIEW_REQUIRED')).toBe('Needs approval');
    expect(formatReviewDecision('APPROVED')).toBe('Approved');
    expect(formatReviewDecision('CHANGES_REQUESTED')).toBe('Changes requested');
    expect(formatReviewDecision(null)).toBeNull();
    expect(isPrApproved('APPROVED')).toBe(true);
    expect(isPrApproved('REVIEW_REQUIRED')).toBe(false);
    expect(isPrApproved(null)).toBe(false);
  });
});

describe('checkStatusLabel', () => {
  it('labels a CHANGES_REQUESTED review gate as Changes requested', () => {
    expect(
      checkStatusLabel({ kind: 'review', state: 'CHANGES_REQUESTED', bucket: 'fail' }),
    ).toBe('Changes requested');
  });
});

describe('chat header PR label', () => {
  const open = { merged: false, closed: false, draft: false, reviewDecision: null };
  const word = (opts: Parameters<typeof prPillLabel>[0]) => prPillLabel(opts)?.word ?? null;

  it('uses the sidebar words: Pending is mine, Review is theirs', () => {
    expect(word({ ...open, owner: 'mine' })).toBe('Pending');
    expect(word({ ...open, owner: 'theirs' })).toBe('Review');
    expect(word({ ...open, reviewDecision: 'REVIEW_REQUIRED', owner: 'mine' })).toBe('Pending');
    // Before the login loads there is no waiting word rather than a guess.
    expect(word({ ...open, owner: null })).toBeNull();
    expect(word({ ...open, owner: 'mine', inReview: false })).toBeNull();
  });

  it('prefers lifecycle over review decision', () => {
    expect(word({ ...open, merged: true, reviewDecision: 'REVIEW_REQUIRED' })).toBe('Merged');
    expect(word({ ...open, closed: true, reviewDecision: 'APPROVED' })).toBe('Closed');
    expect(word({ ...open, draft: true, reviewDecision: 'REVIEW_REQUIRED', owner: 'mine' })).toBe('Draft');
  });

  it('says CI failing first, then Conflicts, then Changes requested', () => {
    expect(word({ ...open, reviewDecision: 'APPROVED', checksFailed: true, mergeConflicts: true })).toBe('CI failing');
    expect(word({ ...open, draft: true, mergeConflicts: true })).toBe('Conflicts');
    expect(word({ ...open, reviewDecision: 'CHANGES_REQUESTED', mergeConflicts: true })).toBe('Conflicts');
    expect(word({ ...open, reviewDecision: 'CHANGES_REQUESTED', owner: 'mine' })).toBe('Changes requested');
    expect(word({ ...open, reviewDecision: 'APPROVED', owner: 'theirs' })).toBe('Approved');
  });

  it('keeps the merge queue out of the label; the git button says Queued', () => {
    expect(word({ ...open, reviewDecision: 'APPROVED', checksFailed: true, mergeConflicts: true, inMergeQueue: true })).toBe(
      'Approved',
    );
  });

  it('maps each label to one pill tone', () => {
    expect(prPillTone('draft')).toBe('draft');
    expect(prPillTone('pending')).toBe('pending');
    expect(prPillTone('review')).toBe('open');
    expect(prPillTone('ci_failing')).toBe('rejected');
    expect(prPillTone('changes_requested')).toBe('rejected');
    expect(prPillTone('conflicts')).toBe('conflicts');
    expect(prPillTone('approved')).toBe('approved');
    expect(prPillTone('merged')).toBe('merged');
    expect(prPillTone('closed')).toBe('closed');
    expect(prPillTone(null)).toBe('');
  });
});

describe('hasMergeConflictChecks', () => {
  it('detects CONFLICTING / DIRTY mergeability rows', () => {
    expect(hasMergeConflictChecks([])).toBe(false);
    expect(
      hasMergeConflictChecks([
        { kind: 'mergeability', state: 'CONFLICTING', name: 'Merge conflicts' },
      ]),
    ).toBe(true);
    expect(
      hasMergeConflictChecks([{ kind: 'mergeability', state: 'BEHIND', name: 'Branch behind' }]),
    ).toBe(false);
  });
});

describe('hasBranchBehindChecks', () => {
  it('detects BEHIND mergeability rows', () => {
    expect(
      hasBranchBehindChecks([{ kind: 'mergeability', state: 'BEHIND', name: 'Branch behind' }]),
    ).toBe(true);
    expect(
      hasBranchBehindChecks([
        { kind: 'mergeability', state: 'CONFLICTING', name: 'Merge conflicts' },
      ]),
    ).toBe(false);
  });
});

describe('classifyMergeIssue', () => {
  it('maps GitHub mergeable / mergeStateStatus', () => {
    expect(
      classifyMergeIssue({ mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY' }),
    ).toBe('conflicts');
    expect(classifyMergeIssue({ mergeable: 'MERGEABLE', mergeStateStatus: 'BEHIND' })).toBe(
      'behind',
    );
    expect(
      classifyMergeIssue({
        mergeable: 'CONFLICTING',
        mergeStateStatus: 'DIRTY',
        inMergeQueue: true,
      }),
    ).toBeNull();
  });
});

describe('checksFromRuns', () => {
  const run = (bucket: PrCheckRun['bucket']): PrCheckRun => ({
    name: 'CI',
    state: 'SUCCESS',
    bucket,
    startedAt: null,
    completedAt: null,
    link: null,
    description: null,
    workflow: null,
    kind: 'ci',
  });

  it('maps pass / fail / pending buckets', () => {
    expect(checksFromRuns(null)).toEqual({
      checksFailed: false,
      checksPending: false,
      checksPassed: false,
    });
    expect(checksFromRuns([run('pass')])).toEqual({
      checksFailed: false,
      checksPending: false,
      checksPassed: true,
    });
    expect(checksFromRuns([run('fail')])).toMatchObject({
      checksFailed: true,
      checksPassed: false,
    });
    expect(checksTabShortLabel([run('pass')])).toBe('CI ✓');
    expect(checksTabShortLabel([run('fail')])).toBe('CI 1✕');
  });

  it('does not treat behind-base info as a CI failure', () => {
    const behind: PrCheckRun = {
      name: 'Branch behind',
      state: 'BEHIND',
      bucket: 'info',
      startedAt: null,
      completedAt: null,
      link: null,
      description: null,
      workflow: 'mergeability',
      kind: 'mergeability',
    };
    expect(summarizeChecks([behind])).toEqual({
      failed: 0,
      pending: 0,
      passed: 0,
      total: 0,
      label: '',
    });
    expect(checksFromRuns([behind, run('pass')])).toEqual({
      checksFailed: false,
      checksPending: false,
      checksPassed: true,
    });
    expect(summarizeChecks([behind, run('pass')]).label).toBe('Passed (1/1)');
    expect(checksTabShortLabel([behind])).toBe('CI');
  });

  it('counts merge conflicts as a Checks-tab failure but not as CI red', () => {
    const conflicts: PrCheckRun = {
      name: 'Merge conflicts',
      state: 'CONFLICTING',
      bucket: 'fail',
      startedAt: null,
      completedAt: null,
      link: null,
      description: null,
      workflow: 'mergeability',
      kind: 'mergeability',
    };
    expect(summarizeChecks([conflicts, run('pass')])).toEqual({
      failed: 1,
      pending: 0,
      passed: 1,
      total: 2,
      label: 'Failed (1/2)',
    });
    expect(checksFromRuns([conflicts, run('pass')])).toEqual({
      checksFailed: false,
      checksPending: false,
      checksPassed: true,
    });
    expect(checksTabShortLabel([conflicts])).toBe('CI');
    expect(checksTabShortLabel([conflicts, run('fail')])).toBe('CI 1✕');
    expect(
      checksFromRuns([
        {
          name: 'Code review',
          state: 'CHANGES_REQUESTED',
          bucket: 'fail',
          startedAt: null,
          completedAt: null,
          link: null,
          description: null,
          workflow: 'review',
          kind: 'review',
        },
        run('pass'),
      ]),
    ).toEqual({
      checksFailed: false,
      checksPending: false,
      checksPassed: true,
    });
  });
});
