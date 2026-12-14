import { beforeEach, describe, expect, it, vi } from 'vitest';
import { postGitHubComment } from './github-tools.js';

const gh = vi.hoisted(() => ({
  writeGitHubPullRequest: vi.fn(async () => ({ ok: 'pr' })),
  commentGitHubIssue: vi.fn(async () => ({ ok: 'issue' })),
}));
// No real `gh`: the repo resolves to acme/app, and the senders are spies.
vi.mock('../integrations/github-issues.js', async (importActual) => ({
  ...(await importActual<typeof import('../integrations/github-issues.js')>()),
  commentGitHubIssue: gh.commentGitHubIssue,
  resolveGitHubIssueRepo: vi.fn(async (repoPath?: string) => ({ cwd: repoPath ?? '', slug: 'acme/app', repoArgs: [] })),
}));
vi.mock('../integrations/github-pr-comments.js', async (importActual) => ({
  ...(await importActual<typeof import('../integrations/github-pr-comments.js')>()),
  writeGitHubPullRequest: gh.writeGitHubPullRequest,
}));
vi.mock('../integrations/issues.js', async (importActual) => ({
  ...(await importActual<typeof import('../integrations/issues.js')>()),
  cursorIssuesUnavailableReason: vi.fn(async () => null),
}));

const json = (result: { content: Array<{ type: string; text: string }> }) => JSON.parse(result.content[0]!.text);

describe('github_comment posts PR comments, reviews, and issue comments directly', () => {
  beforeEach(() => {
    gh.writeGitHubPullRequest.mockClear();
    gh.commentGitHubIssue.mockClear();
  });

  it.each(['comment', 'approve', 'request_changes'] as const)('a PR %s goes straight to gh pr', async (review) => {
    const id = 'https://github.com/acme/app/pull/12';
    expect(await postGitHubComment({ id, body: 'Looks good.', review, repoPath: '/repo' }).then(json)).toEqual({ ok: 'pr' });
    expect(gh.writeGitHubPullRequest).toHaveBeenCalledWith({ id, body: 'Looks good.', review }, { repoPath: '/repo' });
    expect(gh.commentGitHubIssue).not.toHaveBeenCalled();
  });

  it('an issue comment stays an issue comment', async () => {
    expect(await postGitHubComment({ id: '#3', body: 'Fixed.', repoPath: '/repo' }).then(json)).toEqual({ ok: 'issue' });
    expect(gh.commentGitHubIssue).toHaveBeenCalledWith({ id: '#3', body: 'Fixed.' }, { repoPath: '/repo' });
    expect(gh.writeGitHubPullRequest).not.toHaveBeenCalled();
  });
});
