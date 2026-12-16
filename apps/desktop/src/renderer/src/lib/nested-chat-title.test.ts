import { describe, expect, it } from 'vitest';
import { nestedChatDisplayTitle } from './nested-chat-title';

const spinnerChat = {
  worktreePath: '/wt/lens',
  branchName: 'feat/replace-spinner',
  prTitle: 'feat: replace full-page spinner',
};

describe('nestedChatDisplayTitle', () => {
  it('does not repeat the worktree name on the first unsynced chat', () => {
    expect(
      nestedChatDisplayTitle(
        { title: 'Kashiwa Reysol', userSetTitle: false, worktreePath: '/wt/kashiwa-reysol' },
        'Kashiwa Reysol',
      ),
    ).toBe('New agent');
  });

  it('keeps a soccer nickname that is not the parent', () => {
    expect(
      nestedChatDisplayTitle(
        {
          title: 'Sanfrecce Hiroshima',
          userSetTitle: true,
          worktreePath: '/wt/kashiwa-reysol',
        },
        'Kashiwa Reysol',
      ),
    ).toBe('Sanfrecce Hiroshima');
  });

  it('recovers the soccer nickname when a pre-update chat stored the PR title', () => {
    expect(
      nestedChatDisplayTitle(
        {
          ...spinnerChat,
          title: 'feat: replace full-page spinner',
          userSetTitle: false,
        },
        'feat: replace full-page spinner',
      ),
    ).toBe('Lens');
  });

  it('treats a truncated PR copy as the worktree, not the agent', () => {
    expect(
      nestedChatDisplayTitle(
        {
          ...spinnerChat,
          title: 'feat: replace full-page spinn',
          userSetTitle: false,
        },
        'feat: replace full-page spinner',
      ),
    ).toBe('Lens');
  });

  it('keeps a purpose name that is not the PR', () => {
    expect(
      nestedChatDisplayTitle(
        {
          ...spinnerChat,
          title: 'Add dark mode to settings',
          userSetTitle: false,
        },
        'feat: replace full-page spinner',
      ),
    ).toBe('Add dark mode to settings');
  });

  it('names the chat whose prompt named the workspace by its agent', () => {
    expect(
      nestedChatDisplayTitle(
        { title: 'Codex second opinion', userSetTitle: true, worktreePath: '/wt/review-212', agent: 'codex' },
        'Codex second opinion',
      ),
    ).toBe('Codex');
    expect(
      nestedChatDisplayTitle(
        { title: 'Untitled', userSetTitle: false, worktreePath: '/wt/lens', agent: 'claude' },
        'Lens',
      ),
    ).toBe('Claude');
  });

  it('names the chat by its agent, not the soccer nickname of its worktree', () => {
    expect(
      nestedChatDisplayTitle(
        { title: 'Fix the billing form', userSetTitle: false, worktreePath: '/wt/kashiwa-reysol', agent: 'claude' },
        'Fix the billing form',
      ),
    ).toBe('Claude');
    expect(
      nestedChatDisplayTitle(
        { title: 'Fix the billing form', userSetTitle: false, worktreePath: '/wt/lens', agent: 'claude' },
        'Fix the billing form',
      ),
    ).toBe('Claude');
  });

  it('keeps a first-prompt purpose that differs from the workspace over the agent', () => {
    expect(
      nestedChatDisplayTitle(
        { title: 'Review #212 billing schema', userSetTitle: true, worktreePath: '/wt/review-212', agent: 'claude' },
        'Codex second opinion',
      ),
    ).toBe('Review #212 billing schema');
  });

  it('treats Untitled as an unnamed first chat', () => {
    expect(
      nestedChatDisplayTitle(
        { title: 'Untitled', userSetTitle: false, worktreePath: '/wt/lens' },
        'Lens',
      ),
    ).toBe('New agent');
  });

  it('does not keep Orchestration as the agent name', () => {
    expect(
      nestedChatDisplayTitle(
        {
          title: 'Orchestration',
          userSetTitle: false,
          worktreePath: '__global__',
        },
        'Orchestration',
      ),
    ).toBe('New agent');
  });
});
