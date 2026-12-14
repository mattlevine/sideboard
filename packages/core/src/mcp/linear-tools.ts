import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { parseIssueSince } from '../integrations/issue-since.js';
import {
  commentLinearIssue,
  createLinearIssue,
  downloadLinearAttachment,
  getLinearIssue,
  listLinearCommentsSince,
  listLinearIssuesFiltered,
  listLinearProjects,
  listLinearTeams,
  updateLinearIssue,
} from '../integrations/linear.js';
import {
  createLinearInitiative,
  createLinearProject,
  createLinearProjectMilestone,
  listLinearInitiatives,
} from '../integrations/linear-projects.js';
import {
  clampMcpIssueLimit,
  formatListedIssuesForMcp,
  mcpIssueUpdatedSinceSchema,
  mcpJson,
} from './issue-list.js';
import { formatLinearIssuePayload, mcpIssueIncludeSchema } from './issue-payload.js';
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

const prioritySchema = z
  .number()
  .int()
  .min(0)
  .max(4)
  .optional()
  .describe('0 none, 1 urgent, 2 high, 3 medium, 4 low');

/** Account Linear tools registered when Settings → Issues Linear is connected. */
export const LINEAR_MCP_TOOL_NAMES = [
  'linear_list_teams',
  'linear_list_projects',
  'linear_list_initiatives',
  'linear_search_issues',
  'linear_get_issue',
  'linear_download_attachment',
  'linear_create_issue',
  'linear_create_project',
  'linear_create_initiative',
  'linear_create_milestone',
  'linear_update_issue',
  'linear_comment',
] as const;

/**
 * Linear ticket tools on the Sideboard MCP server (Account OAuth / API key).
 * Call linear_list_teams first when creating; pass ENG-123 or uuid as id.
 */
export function registerLinearTools(server: McpServer): void {
  server.tool(
    'linear_list_teams',
    'List Linear teams (id, key, name), workflow states, and the active cycle.',
    {},
    async () => {
      try {
        return text(await listLinearTeams());
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'linear_list_projects',
    'List Linear projects (id, name, slugId).',
    {},
    async () => {
      try {
        return text({ projects: await listLinearProjects() });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'linear_list_initiatives',
    'List Linear initiatives (id, name, status).',
    {},
    async () => {
      try {
        return text({ initiatives: await listLinearInitiatives() });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'linear_search_issues',
    'Search or list open Linear issues; truncated=true when more exist.',
    {
      query: z
        .string()
        .optional()
        .describe('Matches identifier, title, description. Omit to list by assignee.'),
      assignee: z
        .string()
        .optional()
        .describe('me, unassigned, all, a user id, or a display name. Default: all with query, else me.'),
      limit: z
        .number()
        .int()
        .positive()
        .max(250)
        .optional()
        .describe('Default 40, max 250.'),
      updatedSince: mcpIssueUpdatedSinceSchema,
    },
    async ({ query, assignee, limit, updatedSince }) => {
      try {
        const page = clampMcpIssueLimit(limit);
        const since = updatedSince ? parseIssueSince(updatedSince) : undefined;
        const listed = await listLinearIssuesFiltered({
          query,
          assignee,
          limit: page + 1,
          updatedSince: since,
        });
        const comments = since
          ? await listLinearCommentsSince({
              since,
              assignee,
              query,
              issueIdentifiers: query
                ? listed.issues.map((issue) => issue.identifier)
                : undefined,
              limit: page + 1,
            })
          : undefined;
        return mcpJson(
          formatListedIssuesForMcp(
            {
              source: 'linear',
              viewer: listed.viewer,
              issues: listed.issues,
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
    'linear_get_issue',
    'Get a Linear issue (uuid or ENG-123): description, comments, relations, parent/children, project, attachments.',
    { id: z.string(), include: mcpIssueIncludeSchema },
    async ({ id, include }) => {
      try {
        return text(formatLinearIssuePayload(await getLinearIssue(id), include));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'linear_download_attachment',
    'Download a Linear attachment into `.context/attachments/`. Returns its worktree-relative path.',
    {
      id: z.string().describe('Attachment uuid or uploads.linear.app URL from linear_get_issue.'),
      name: z.string().optional().describe('Filename override.'),
      repoPath: z
        .string()
        .optional()
        .describe('Worktree path; default cwd.'),
    },
    async ({ id, name, repoPath }) => {
      try {
        return text(await downloadLinearAttachment({ id, name }, { destPath: repoPath }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'linear_create_issue',
    'Create a Linear issue. team is id, key, or name; state is name, type, or id; assignee is "me" or a user id.',
    {
      team: z.string(),
      title: z.string(),
      description: z.string().optional(),
      state: z.string().optional(),
      assignee: z.string().nullable().optional(),
      priority: prioritySchema,
      parent: z
        .string()
        .optional()
        .describe('Parent uuid or ENG-123: nests this spin-off as a sub-issue.'),
    },
    async (args) => {
      try {
        return text(await createLinearIssue(args));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'linear_create_initiative',
    'Create a Linear initiative. status: Proposed, Planned, Active, Completed, or Canceled. owner is "me" or a user id.',
    {
      name: z.string(),
      description: z.string().optional(),
      content: z.string().optional().describe('Markdown body.'),
      status: z.string().optional(),
      owner: z.string().nullable().optional(),
      targetDate: z.string().optional().describe('YYYY-MM-DD'),
      color: z.string().optional(),
    },
    async (args) => {
      try {
        return text(await createLinearInitiative(args));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'linear_create_project',
    'Create a Linear project on team and/or teams (id, key, or name). lead is "me" or a user id.',
    {
      name: z.string(),
      team: z.string().optional(),
      teams: z.array(z.string()).optional(),
      description: z.string().optional(),
      content: z.string().optional().describe('Markdown body.'),
      lead: z.string().nullable().optional(),
      startDate: z.string().optional().describe('YYYY-MM-DD'),
      targetDate: z.string().optional().describe('YYYY-MM-DD'),
      initiative: z.string().optional().describe('Initiative id or name to link.'),
    },
    async (args) => {
      try {
        return text(await createLinearProject(args));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'linear_create_milestone',
    'Create a milestone on a Linear project (name, id, or slug).',
    {
      project: z.string(),
      name: z.string(),
      description: z.string().optional(),
      targetDate: z.string().optional().describe('YYYY-MM-DD'),
    },
    async (args) => {
      try {
        return text(await createLinearProjectMilestone(args));
      } catch (err) {
        return fail(err);
      }
    },
  );

  const relationInputSchema = z.object({
    type: z
      .string()
      .describe('blocks, blockedBy, related, duplicate, or duplicateOf, from this issue\'s view.'),
    issue: z.string().describe('uuid or ENG-123.'),
  });

  server.tool(
    'linear_update_issue',
    'Update a Linear issue (uuid or ENG-123). ' + REVIEW_WRITE_RULE,
    {
      id: z.string(),
      title: z.string().optional(),
      description: z.string().optional(),
      state: z.string().optional(),
      assignee: z.string().nullable().optional(),
      priority: prioritySchema,
      cycle: z
        .string()
        .nullable()
        .optional()
        .describe('Name, number, "current", or "none".'),
      labels: z
        .array(z.string())
        .optional()
        .describe('Replaces all labels; [] clears.'),
      project: z
        .string()
        .nullable()
        .optional()
        .describe('Name, id, slug, or "none".'),
      parent: z
        .string()
        .nullable()
        .optional()
        .describe('uuid or ENG-123, or "none".'),
      relations: z
        .array(relationInputSchema)
        .optional(),
      removeRelations: z
        .array(relationInputSchema)
        .optional(),
    },
    async (args) => {
      try {
        return text(await updateLinearIssue(args));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'linear_comment',
    'Add a markdown comment on a Linear issue (uuid or ENG-123). ' + REVIEW_WRITE_RULE,
    {
      id: z.string(),
      body: z.string(),
    },
    async (args) => {
      try {
        return mcpJson(await commentLinearIssue(args));
      } catch (err) {
        return fail(err);
      }
    },
  );
}
