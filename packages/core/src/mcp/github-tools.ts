import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { resolveRepoRoot } from '../git/worktree.js';
import {
  commentGitHubIssue,
  createGitHubIssue,
  downloadGitHubIssueAttachment,
  getGitHubIssue,
  listGitHubIssueCommentsSince,
  listGitHubProjects,
  updateGitHubIssue,
} from '../integrations/github-issues.js';
import { writeGitHubPullRequest, type GitHubPrWrite } from '../integrations/github-pr-comments.js';
import { cursorIssuesUnavailableReason, listGitHubIssues } from '../integrations/issues.js';
import { parseIssueSince } from '../integrations/issue-since.js';
import {
  clampMcpIssueLimit,
  formatListedIssuesForMcp,
  mcpJson,
} from './issue-list.js';
import { formatGitHubIssuePayload } from './issue-payload.js';
import { GITHUB_ISSUE_TOOL_SPECS } from './github-tool-specs.js';

function text(payload: unknown, isError = false) {
  return mcpJson(payload, isError);
}

function fail(err: unknown) {
  return text(
    { error: err instanceof Error ? err.message : String(err) },
    true,
  );
}

/** Origin has no issues. GitHub issue tools stop before calling `gh`. */
async function cursorIssueBlock(repoPath: string | undefined): Promise<string | null> {
  const cwd = await resolveRepoRoot((repoPath ?? '').trim() || process.cwd());
  return cursorIssuesUnavailableReason(cwd);
}

/** `github_comment`: an issue comment, or with `review` a PR comment or review. */
export async function postGitHubComment({
  id,
  body,
  review,
  repoPath,
}: {
  id: string;
  body: string;
  review?: GitHubPrWrite;
  repoPath?: string;
}) {
  try {
    const blocked = await cursorIssueBlock(repoPath);
    if (blocked) throw new Error(blocked);
    return text(
      await (review ? writeGitHubPullRequest({ id, body, review }, { repoPath }) : commentGitHubIssue({ id, body }, { repoPath })),
    );
  } catch (err) {
    return fail(err);
  }
}

export { GITHUB_ISSUE_MCP_TOOL_NAMES } from './github-tool-specs.js';

/**
 * GitHub Issues via Account `gh` (Settings → Git). Not a vendor GitHub MCP.
 */
export function registerGithubIssueTools(server: McpServer): void {
  server.tool(
    'github_search_issues',
    GITHUB_ISSUE_TOOL_SPECS.github_search_issues.description,
    GITHUB_ISSUE_TOOL_SPECS.github_search_issues.inputSchema,
    async ({ query, assignee, limit, updatedSince, repoPath }) => {
      try {
        const cwd = await resolveRepoRoot((repoPath ?? '').trim() || process.cwd());
        const page = clampMcpIssueLimit(limit);
        const blocked = await cursorIssuesUnavailableReason(cwd);
        if (blocked) {
          return mcpJson(
            formatListedIssuesForMcp(
              { source: 'github', issues: [], unavailableReason: blocked },
              page,
            ),
          );
        }
        const since = updatedSince ? parseIssueSince(updatedSince) : undefined;
        const issues = await listGitHubIssues(cwd, {
          query,
          assignee: assignee || (query ? 'all' : 'me'),
          limit: page + 1,
          updatedSince: since,
        });
        const comments = since
          ? await listGitHubIssueCommentsSince({
              since,
              repoPath: cwd,
              issueIdentifiers: issues.map((issue) => issue.identifier),
              limit: page + 1,
            })
          : undefined;
        return mcpJson(
          formatListedIssuesForMcp(
            {
              source: 'github',
              issues,
              since,
              comments,
            },
            page,
          ),
        );
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'github_list_projects',
    GITHUB_ISSUE_TOOL_SPECS.github_list_projects.description,
    GITHUB_ISSUE_TOOL_SPECS.github_list_projects.inputSchema,
    async ({ repoPath }) => {
      try {
        const blocked = await cursorIssueBlock(repoPath);
        if (blocked) throw new Error(blocked);
        return text({ projects: await listGitHubProjects({ repoPath }) });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'github_get_issue',
    GITHUB_ISSUE_TOOL_SPECS.github_get_issue.description,
    GITHUB_ISSUE_TOOL_SPECS.github_get_issue.inputSchema,
    async ({ id, include, repoPath }) => {
      try {
        const blocked = await cursorIssueBlock(repoPath);
        if (blocked) throw new Error(blocked);
        return text(formatGitHubIssuePayload(await getGitHubIssue(id, { repoPath }), include));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'github_download_attachment',
    GITHUB_ISSUE_TOOL_SPECS.github_download_attachment.description,
    GITHUB_ISSUE_TOOL_SPECS.github_download_attachment.inputSchema,
    async ({ url, name, repoPath }) => {
      try {
        return text(await downloadGitHubIssueAttachment({ url, name }, { repoPath }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'github_comment',
    GITHUB_ISSUE_TOOL_SPECS.github_comment.description,
    GITHUB_ISSUE_TOOL_SPECS.github_comment.inputSchema,
    async (input) => postGitHubComment(input),
  );

  server.tool(
    'github_update_issue',
    GITHUB_ISSUE_TOOL_SPECS.github_update_issue.description,
    GITHUB_ISSUE_TOOL_SPECS.github_update_issue.inputSchema,
    async (args) => {
      try {
        const blocked = await cursorIssueBlock(args.repoPath);
        if (blocked) throw new Error(blocked);
        return text(await updateGitHubIssue(args, { repoPath: args.repoPath }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'github_create_issue',
    GITHUB_ISSUE_TOOL_SPECS.github_create_issue.description,
    GITHUB_ISSUE_TOOL_SPECS.github_create_issue.inputSchema,
    async (args) => {
      try {
        const blocked = await cursorIssueBlock(args.repoPath);
        if (blocked) throw new Error(blocked);
        return text(await createGitHubIssue(args, { repoPath: args.repoPath }));
      } catch (err) {
        return fail(err);
      }
    },
  );
}
