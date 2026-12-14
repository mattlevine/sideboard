import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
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
  mcpIssueUpdatedSinceSchema,
  mcpJson,
} from './issue-list.js';
import { formatGitHubIssuePayload, mcpIssueIncludeSchema } from './issue-payload.js';
import { REVIEW_WRITE_RULE } from './review-write-rule.js';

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

const repoPathSchema = z
  .string()
  .optional()
  .describe('Worktree path; default cwd.');

export const GITHUB_ISSUE_MCP_TOOL_NAMES = [
  'github_search_issues',
  'github_list_projects',
  'github_get_issue',
  'github_download_attachment',
  'github_comment',
  'github_update_issue',
  'github_create_issue',
] as const;

/**
 * GitHub Issues via Account `gh` (Settings → Git). Not a vendor GitHub MCP.
 */
export function registerGithubIssueTools(server: McpServer): void {
  server.tool(
    'github_search_issues',
    'Search or list open GitHub issues in this repo via Account gh; truncated=true when more exist. A Cursor or Entire origin returns unavailableReason (Entire tickets are Trails).',
    {
      query: z
        .string()
        .optional()
        .describe('Matches title, body, identifiers. Omit to list by assignee.'),
      assignee: z
        .string()
        .optional()
        .describe('me, unassigned, all, or a login. Default: all with query, else me.'),
      limit: z
        .number()
        .int()
        .positive()
        .max(250)
        .optional()
        .describe('Default 40, max 250.'),
      updatedSince: mcpIssueUpdatedSinceSchema,
      repoPath: repoPathSchema,
    },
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
    'List open GitHub Projects for the signed-in user and the repo owner (title, number, id). Missing read:project: run `gh auth refresh -s read:project`.',
    { repoPath: repoPathSchema },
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
    'Get a GitHub issue (#123 or URL): body, comments, state, projects, attachments. projectsError means Projects was refused, usually missing read:project.',
    { id: z.string(), include: mcpIssueIncludeSchema, repoPath: repoPathSchema },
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
    'Download a GitHub issue attachment into `.context/attachments/`. Returns its worktree-relative path.',
    {
      url: z.string().describe('github.com/user-attachments or githubusercontent.com URL.'),
      name: z.string().optional().describe('Filename override.'),
      repoPath: repoPathSchema,
    },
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
    'Comment on a GitHub issue (#123 or URL), or on a pull request with review. ' +
      REVIEW_WRITE_RULE,
    {
      id: z.string(),
      body: z.string(),
      review: z
        .enum(['comment', 'approve', 'request_changes'])
        .optional()
        .describe('Pull request only: comment, approve, or request_changes.'),
      repoPath: repoPathSchema,
    },
    async (input) => postGitHubComment(input),
  );

  const relationInputSchema = z.object({
    type: z.string().describe('blocks or blockedBy, from this issue\'s view.'),
    issue: z.string().describe('#123 or URL.'),
  });

  server.tool(
    'github_update_issue',
    'Update a GitHub issue (#123 or URL). Relations need `gh` 2.94+. ' + REVIEW_WRITE_RULE,
    {
      id: z.string(),
      title: z.string().optional(),
      body: z.string().optional(),
      state: z.string().optional().describe('open or closed'),
      labels: z
        .array(z.string())
        .optional()
        .describe('Replaces all labels; [] clears.'),
      project: z
        .string()
        .nullable()
        .optional()
        .describe('Project title, or "none" to remove all.'),
      parent: z
        .string()
        .nullable()
        .optional()
        .describe('#123 or URL, or "none".'),
      relations: z
        .array(relationInputSchema)
        .optional(),
      removeRelations: z
        .array(relationInputSchema)
        .optional(),
      repoPath: repoPathSchema,
    },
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
    'Create a GitHub issue.',
    {
      title: z.string(),
      body: z.string().optional(),
      parent: z.string().optional().describe('Parent #123 or URL: marks this spin-off in the body.'),
      repoPath: repoPathSchema,
    },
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
