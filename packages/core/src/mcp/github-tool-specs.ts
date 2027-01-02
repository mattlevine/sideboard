/**
 * Sideboard's GitHub issue tools as a model sees them: names, descriptions and
 * arguments. The Mac (github-tools.ts) and a cloud workspace
 * (cloud/workspace/github-issue-tools.ts) register from this one list, and the
 * cloud host checks what it is sent against the same arguments.
 */
import { z } from 'zod';
import { mcpIssueUpdatedSinceSchema } from './issue-list.js';
import { mcpIssueIncludeSchema } from './issue-payload.js';
import { REVIEW_WRITE_RULE } from './review-write-rule.js';

export const githubRepoPathSchema = z
  .string()
  .optional()
  .describe('Worktree path; default cwd.');

const relationInputSchema = z.object({
  type: z.string().describe('blocks or blockedBy, from this issue\'s view.'),
  issue: z.string().describe('#123 or URL.'),
});

export const GITHUB_ISSUE_TOOL_SPECS = {
  github_search_issues: {
    description:
      'Search or list open GitHub issues in this repo; truncated=true when more exist. A Cursor or Entire origin returns unavailableReason.',
    inputSchema: {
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
      repoPath: githubRepoPathSchema,
    },
  },
  github_list_projects: {
    description:
      'List open GitHub Projects for you and the repo owner (title, number, id). Needs read:project (`gh auth refresh -s read:project`).',
    inputSchema: { repoPath: githubRepoPathSchema },
  },
  github_get_issue: {
    description:
      'Get a GitHub issue (#123 or URL): body, comments, state, projects, attachments. projectsError: usually missing read:project.',
    inputSchema: { id: z.string(), include: mcpIssueIncludeSchema, repoPath: githubRepoPathSchema },
  },
  github_download_attachment: {
    description:
      'Download a GitHub issue attachment into `.context/attachments/`. Returns its worktree-relative path.',
    inputSchema: {
      url: z.string().describe('github.com/user-attachments or githubusercontent.com URL.'),
      name: z.string().optional(),
      repoPath: githubRepoPathSchema,
    },
  },
  github_comment: {
    description: 'Comment on a GitHub issue (#123 or URL), or on a pull request with review. ' + REVIEW_WRITE_RULE,
    inputSchema: {
      id: z.string(),
      body: z.string(),
      review: z
        .enum(['comment', 'approve', 'request_changes'])
        .optional()
        .describe('Pull request only: comment, approve, or request_changes.'),
      repoPath: githubRepoPathSchema,
    },
  },
  github_update_issue: {
    description: 'Update a GitHub issue (#123 or URL). Relations need `gh` 2.94+. ' + REVIEW_WRITE_RULE,
    inputSchema: {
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
      repoPath: githubRepoPathSchema,
    },
  },
  github_create_issue: {
    description: 'Create a GitHub issue.',
    inputSchema: {
      title: z.string(),
      body: z.string().optional(),
      parent: z.string().optional().describe('Parent #123 or URL: marks this spin-off in the body.'),
      repoPath: githubRepoPathSchema,
    },
  },
} as const;

export type GithubIssueToolName = keyof typeof GITHUB_ISSUE_TOOL_SPECS;

export const GITHUB_ISSUE_MCP_TOOL_NAMES = Object.keys(GITHUB_ISSUE_TOOL_SPECS) as GithubIssueToolName[];
