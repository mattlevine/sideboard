import { describe, expect, it } from 'vitest';
import { PR_LABEL_WORD, prLabel, type PrLabelFacts, type PrLabelId, type PrOwner } from './pr-label.js';

const OPEN: PrLabelFacts = { hasPr: true, merged: false, closed: false, draft: false, owner: 'mine' };

function id(facts: Partial<PrLabelFacts>): PrLabelId | null {
  return prLabel({ ...OPEN, ...facts })?.id ?? null;
}

const OWNERS: Array<PrOwner | null> = ['mine', 'theirs', null];

describe('prLabel', () => {
  it('uses the agreed words', () => {
    expect(PR_LABEL_WORD).toEqual({
      new: 'New',
      draft: 'Draft',
      pending: 'Pending',
      review: 'Review',
      changes_requested: 'Changes requested',
      ci_failing: 'CI failing',
      conflicts: 'Conflicts',
      approved: 'Approved',
      merged: 'Merged',
      closed: 'Closed',
    });
  });

  // Each state alone, for my pull request, someone else's, and before the login loads.
  const SINGLE: Array<[string, Partial<PrLabelFacts>, Record<'mine' | 'theirs' | 'unknown', PrLabelId | null>]> = [
    ['no pull request', { hasPr: false }, { mine: 'new', theirs: 'new', unknown: 'new' }],
    ['merged', { merged: true }, { mine: 'merged', theirs: 'merged', unknown: 'merged' }],
    ['closed', { closed: true }, { mine: 'closed', theirs: 'closed', unknown: 'closed' }],
    ['draft', { draft: true }, { mine: 'draft', theirs: 'draft', unknown: 'draft' }],
    ['waiting for review', { reviewDecision: 'REVIEW_REQUIRED' }, { mine: 'pending', theirs: 'review', unknown: null }],
    ['no decision yet', { reviewDecision: null }, { mine: 'pending', theirs: 'review', unknown: null }],
    ['changes requested', { reviewDecision: 'CHANGES_REQUESTED' }, { mine: 'changes_requested', theirs: 'changes_requested', unknown: 'changes_requested' }],
    ['CI failing', { ciFailing: true }, { mine: 'ci_failing', theirs: 'ci_failing', unknown: 'ci_failing' }],
    ['merge conflicts', { conflicts: true }, { mine: 'conflicts', theirs: 'conflicts', unknown: 'conflicts' }],
    ['approved', { reviewDecision: 'APPROVED' }, { mine: 'approved', theirs: 'approved', unknown: 'approved' }],
  ];

  for (const [name, facts, want] of SINGLE) {
    it(`labels ${name}`, () => {
      for (const owner of OWNERS) {
        expect(id({ ...facts, owner }), `${name}, ${owner ?? 'unknown'}`).toBe(want[owner ?? 'unknown']);
      }
    });
  }

  it('keeps Pending for mine and Review for theirs', () => {
    expect(prLabel({ ...OPEN, owner: 'mine' })).toEqual({
      id: 'pending',
      word: 'Pending',
      title: 'Your pull request, waiting for review',
    });
    expect(prLabel({ ...OPEN, owner: 'theirs' })).toEqual({
      id: 'review',
      word: 'Review',
      title: "Someone else's pull request, waiting for your review",
    });
  });

  it('ranks CI failing over everything open, Pending and Review included', () => {
    for (const owner of OWNERS) {
      expect(id({ owner, ciFailing: true })).toBe('ci_failing');
      expect(id({ owner, ciFailing: true, draft: true })).toBe('ci_failing');
      expect(id({ owner, ciFailing: true, reviewDecision: 'APPROVED' })).toBe('ci_failing');
      expect(id({ owner, ciFailing: true, reviewDecision: 'CHANGES_REQUESTED' })).toBe('ci_failing');
      expect(id({ owner, ciFailing: true, conflicts: true })).toBe('ci_failing');
    }
  });

  it('ranks conflicts over draft, changes requested and approved', () => {
    for (const owner of OWNERS) {
      expect(id({ owner, conflicts: true, draft: true })).toBe('conflicts');
      expect(id({ owner, conflicts: true, reviewDecision: 'CHANGES_REQUESTED' })).toBe('conflicts');
      expect(id({ owner, conflicts: true, reviewDecision: 'APPROVED' })).toBe('conflicts');
    }
  });

  it('keeps a draft a draft whatever its review decision', () => {
    for (const owner of OWNERS) {
      expect(id({ owner, draft: true, reviewDecision: 'CHANGES_REQUESTED' })).toBe('draft');
      expect(id({ owner, draft: true, reviewDecision: 'APPROVED' })).toBe('draft');
    }
  });

  it('ranks merged and closed over open problems', () => {
    expect(id({ merged: true, ciFailing: true, conflicts: true })).toBe('merged');
    expect(id({ closed: true, ciFailing: true })).toBe('closed');
    expect(id({ merged: true, closed: true })).toBe('merged');
  });

  it('names the other open problems in the title, not in a second element', () => {
    expect(prLabel({ ...OPEN, ciFailing: true, conflicts: true, reviewDecision: 'CHANGES_REQUESTED' })?.title).toBe(
      'CI is failing · also merge conflicts, changes requested',
    );
    expect(prLabel({ ...OPEN, conflicts: true, reviewDecision: 'CHANGES_REQUESTED' })?.title).toBe(
      'Merge conflicts with the base branch · also changes requested',
    );
    expect(prLabel({ ...OPEN, ciFailing: true })?.title).toBe('CI is failing');
  });

  it('lets the merge queue report its own checks, conflicts and requested changes', () => {
    const queued = { ...OPEN, inMergeQueue: true, ciFailing: true, conflicts: true };
    expect(id({ ...queued, reviewDecision: 'APPROVED' })).toBe('approved');
    expect(prLabel({ ...queued, reviewDecision: 'APPROVED' })?.title).toBe('Approved, not merged · also in the merge queue');
    expect(id({ ...queued, owner: 'mine' })).toBe('pending');
    expect(id({ ...queued, owner: 'theirs' })).toBe('review');
    expect(id({ ...queued, reviewDecision: 'CHANGES_REQUESTED', owner: 'theirs' })).toBe('review');
  });

  it('leaves my published pull request unlabeled until it carries the ready-for-review label', () => {
    expect(id({ owner: 'mine', inReview: false })).toBeNull();
    expect(id({ owner: 'mine', inReview: true })).toBe('pending');
    // Someone else's is waiting on me either way, and problems still show.
    expect(id({ owner: 'theirs', inReview: false })).toBe('review');
    expect(id({ owner: 'mine', inReview: false, ciFailing: true })).toBe('ci_failing');
    expect(id({ owner: 'mine', inReview: false, reviewDecision: 'APPROVED' })).toBe('approved');
  });

  it('reads review decisions in any case', () => {
    expect(id({ reviewDecision: 'approved' })).toBe('approved');
    expect(id({ reviewDecision: ' changes_requested ' })).toBe('changes_requested');
  });
});
