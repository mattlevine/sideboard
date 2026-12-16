import { describe, expect, it } from 'vitest';
import { PR_LABEL_WORD, prLabel, type PrLabelFacts, type PrLabelId, type PrViewerRole } from './pr-label.js';

const OPEN: PrLabelFacts = { hasPr: true, merged: false, closed: false, draft: false, viewerRole: 'author' };

function id(facts: Partial<PrLabelFacts>): PrLabelId {
  return prLabel({ ...OPEN, ...facts }).id;
}

const ROLES: Array<PrViewerRole | null> = ['author', 'reviewer', null];

describe('prLabel', () => {
  it('uses the agreed words', () => {
    expect(PR_LABEL_WORD).toEqual({
      new: 'New',
      draft: 'Draft',
      pending: 'Pending',
      review: 'Review',
      open: 'Open',
      changes_requested: 'Changes requested',
      ci_failing: 'CI failing',
      conflicts: 'Conflicts',
      approved: 'Approved',
      merged: 'Merged',
      closed: 'Closed',
    });
  });

  // Each state alone: you wrote it, your review is requested, or neither is known.
  const SINGLE: Array<[string, Partial<PrLabelFacts>, Record<'author' | 'reviewer' | 'unknown', PrLabelId>]> = [
    ['no pull request', { hasPr: false }, { author: 'new', reviewer: 'new', unknown: 'new' }],
    ['merged', { merged: true }, { author: 'merged', reviewer: 'merged', unknown: 'merged' }],
    ['closed', { closed: true }, { author: 'closed', reviewer: 'closed', unknown: 'closed' }],
    ['draft', { draft: true }, { author: 'draft', reviewer: 'draft', unknown: 'draft' }],
    ['waiting for review', { reviewDecision: 'REVIEW_REQUIRED' }, { author: 'pending', reviewer: 'review', unknown: 'open' }],
    ['no decision yet', { reviewDecision: null }, { author: 'pending', reviewer: 'review', unknown: 'open' }],
    ['changes requested', { reviewDecision: 'CHANGES_REQUESTED' }, { author: 'changes_requested', reviewer: 'changes_requested', unknown: 'changes_requested' }],
    ['CI failing', { ciFailing: true }, { author: 'ci_failing', reviewer: 'ci_failing', unknown: 'ci_failing' }],
    ['merge conflicts', { conflicts: true }, { author: 'conflicts', reviewer: 'conflicts', unknown: 'conflicts' }],
    ['approved', { reviewDecision: 'APPROVED' }, { author: 'approved', reviewer: 'approved', unknown: 'approved' }],
  ];

  for (const [name, facts, want] of SINGLE) {
    it(`labels ${name}`, () => {
      for (const viewerRole of ROLES) {
        expect(id({ ...facts, viewerRole }), `${name}, ${viewerRole ?? 'unknown'}`).toBe(want[viewerRole ?? 'unknown']);
      }
    });
  }

  it('says Pending only for your own pull request and Review only when your review is requested', () => {
    expect(prLabel({ ...OPEN, viewerRole: 'author' })).toEqual({
      id: 'pending',
      word: 'Pending',
      title: 'Your pull request, waiting for review',
    });
    expect(prLabel({ ...OPEN, viewerRole: 'reviewer' })).toEqual({
      id: 'review',
      word: 'Review',
      title: 'Your review is requested',
    });
    // Neither known: the neutral word, never a guess.
    expect(prLabel({ ...OPEN, viewerRole: null })).toEqual({ id: 'open', word: 'Open', title: 'Open pull request' });
  });

  it('ranks CI failing over everything open, Pending and Review included', () => {
    for (const viewerRole of ROLES) {
      expect(id({ viewerRole, ciFailing: true })).toBe('ci_failing');
      expect(id({ viewerRole, ciFailing: true, draft: true })).toBe('ci_failing');
      expect(id({ viewerRole, ciFailing: true, reviewDecision: 'APPROVED' })).toBe('ci_failing');
      expect(id({ viewerRole, ciFailing: true, reviewDecision: 'CHANGES_REQUESTED' })).toBe('ci_failing');
      expect(id({ viewerRole, ciFailing: true, conflicts: true })).toBe('ci_failing');
    }
  });

  it('ranks conflicts over draft, changes requested and approved', () => {
    for (const viewerRole of ROLES) {
      expect(id({ viewerRole, conflicts: true, draft: true })).toBe('conflicts');
      expect(id({ viewerRole, conflicts: true, reviewDecision: 'CHANGES_REQUESTED' })).toBe('conflicts');
      expect(id({ viewerRole, conflicts: true, reviewDecision: 'APPROVED' })).toBe('conflicts');
    }
  });

  it('keeps a draft a draft whatever its review decision', () => {
    for (const viewerRole of ROLES) {
      expect(id({ viewerRole, draft: true, reviewDecision: 'CHANGES_REQUESTED' })).toBe('draft');
      expect(id({ viewerRole, draft: true, reviewDecision: 'APPROVED' })).toBe('draft');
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
    expect(id({ ...queued, viewerRole: 'author' })).toBe('pending');
    expect(id({ ...queued, viewerRole: 'reviewer' })).toBe('review');
    expect(id({ ...queued, viewerRole: null })).toBe('open');
    expect(id({ ...queued, reviewDecision: 'CHANGES_REQUESTED', viewerRole: 'reviewer' })).toBe('review');
  });

  it('calls my published pull request Open until it carries the ready-for-review label', () => {
    expect(id({ viewerRole: 'author', inReview: false })).toBe('open');
    expect(id({ viewerRole: 'author', inReview: true })).toBe('pending');
    // A requested review waits on me either way, and problems still show.
    expect(id({ viewerRole: 'reviewer', inReview: false })).toBe('review');
    expect(id({ viewerRole: 'author', inReview: false, ciFailing: true })).toBe('ci_failing');
    expect(id({ viewerRole: 'author', inReview: false, reviewDecision: 'APPROVED' })).toBe('approved');
  });

  it('reads review decisions in any case', () => {
    expect(id({ reviewDecision: 'approved' })).toBe('approved');
    expect(id({ reviewDecision: ' changes_requested ' })).toBe('changes_requested');
  });
});
