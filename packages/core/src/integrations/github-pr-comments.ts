import { gh } from '../git/run.js';
import { parseGitHubIssueNumber, requireGhOk, resolveGitHubIssueRepo } from './github-issues.js';

/**
 * What an agent posts on a pull request, through `gh pr` (the `review`
 * option on `github_comment`): a plain PR comment (`gh pr comment`), or a
 * review that approves or requests changes (`gh pr review`).
 */
export const GITHUB_PR_WRITES = {
  comment: { args: ['comment'], label: 'comment' },
  approve: { args: ['review', '--approve'], label: 'review: approve' },
  request_changes: { args: ['review', '--request-changes'], label: 'review: request changes' },
} as const;
export type GitHubPrWrite = keyof typeof GITHUB_PR_WRITES;

/** A PR number from #12, 12, or a pull or issue URL. */
export function parseGitHubPullNumber(id: string): number {
  const pull = id.trim().match(/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/i);
  return pull ? Number(pull[1]) : parseGitHubIssueNumber(id);
}

/** Post a PR comment or review with Account `gh`. Callers gate it (`postCommentThroughGate`). */
export async function writeGitHubPullRequest(
  input: { id: string; body: string; review: GitHubPrWrite },
  opts?: { repoPath?: string | null },
): Promise<{ body: string; review: GitHubPrWrite; url?: string }> {
  const number = parseGitHubPullNumber(input.id);
  const body = input.body.trim();
  if (!body) throw new Error('GitHub PR comment body is required');
  const { cwd, repoArgs } = await resolveGitHubIssueRepo(opts?.repoPath);
  const write = GITHUB_PR_WRITES[input.review];
  const stdout = requireGhOk(
    await gh(['pr', write.args[0], String(number), ...write.args.slice(1), ...repoArgs, '--body', body], cwd, {
      reject: false,
    }),
    `GitHub ${write.label} on PR #${number}`,
  );
  const url = stdout.trim().split(/\s+/).find((part) => /^https?:\/\//i.test(part));
  return { body, review: input.review, url };
}
