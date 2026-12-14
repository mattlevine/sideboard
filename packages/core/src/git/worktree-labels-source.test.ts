import { describe, expect, it } from 'vitest';
import {
  sourceIdentityTitle,
  taskPurposeTitle,
  threadDisplayLabel,
  worktreeAnchorLabel,
} from './worktree-labels.js';

const base = {
  worktreePath: '/ws/sideboard/eng-12-ajax',
  createdAt: '2026-12-14T00:00:00.000Z',
};

describe('workspace names keep their source', () => {
  it('names a PR workspace "#12 title"', () => {
    const pr = { ...base, branchName: 'eng-12-ajax', sourceType: 'pr', sourceRef: '12', prTitle: 'WIP login' };
    expect(sourceIdentityTitle(pr)).toBe('#12 WIP login');
    expect(threadDisplayLabel(pr)).toBe('#12 WIP login');
    expect(worktreeAnchorLabel([pr]).title).toBe('#12 WIP login');
    // The number from the PR URL when the ref is not a number, and no double prefix.
    expect(sourceIdentityTitle({ ...pr, sourceRef: 'feat/x', prUrl: 'https://github.com/a/b/pull/7' })).toBe('#7 WIP login');
    expect(sourceIdentityTitle({ ...pr, prTitle: '#12 WIP login' })).toBe('#12 WIP login');
    expect(sourceIdentityTitle({ ...pr, prTitle: null })).toBeNull();
  });

  it('keeps a ticket workspace "ENG-12 title" after the branch is renamed', () => {
    const ticket = {
      ...base,
      sourceType: 'ticket',
      sourceRef: 'ENG-12',
      title: 'ENG-12 Fix the login redirect',
      userSetTitle: true,
    };
    for (const branchName of ['eng-12-ajax', 'matt/eng-12-fix-login-redirect']) {
      expect(threadDisplayLabel({ ...ticket, branchName })).toBe('ENG-12 Fix the login redirect');
      expect(worktreeAnchorLabel([{ ...ticket, branchName }]).title).toBe('ENG-12 Fix the login redirect');
    }
    expect(worktreeAnchorLabel([{ ...ticket, branchName: 'matt/eng-12-fix-login-redirect' }]).subtitle).toBe(
      'matt/eng-12-fix-login-redirect',
    );
  });

  it('leaves a branch workspace to its purpose, then its renamed branch', () => {
    const plain = { ...base, worktreePath: '/ws/sideboard/ajax', sourceType: 'branch', title: 'Move the relay to Fly' };
    expect(worktreeAnchorLabel([{ ...plain, branchName: 'ajax' }]).title).toBe('Move the relay to Fly');
    expect(worktreeAnchorLabel([{ ...plain, branchName: 'matt/relay-fly' }]).title).toBe('matt/relay-fly');
  });

  it('treats the old brief opener as a placeholder, not a real "Save … unchanged" title', () => {
    expect(taskPurposeTitle('Brief: Save this message unchanged to .context/brief.md…')).toBeNull();
    expect(taskPurposeTitle('Save the draft when the form is unchanged')).toBe(
      'Save the draft when the form is unchanged',
    );
  });
});
