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
    'List Linear teams (id, key, name), workflow states, and the active cycle. Use team key on create; state name or type on create/update; cycle name/"current"/"none" on update.',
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
    'List Linear projects (id, name, slugId). Pass a name or id as project on linear_update_issue / linear_create_milestone. linear_get_issue and search rows also include the project a ticket is on.',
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
    'List Linear initiatives (id, name, status). Pass a name or id as initiative on linear_create_project to link the new project.',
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
    'Search or list open Linear issues. Default 40; pass query and/or limit (max 250) when truncated. assignee: me, unassigned, all (default with query), or a user id/name. Pass updatedSince for new/updated tickets and new comments (e.g. “any updates since yesterday?”). A ticket newly assigned to you opens a workspace only when Settings → Advanced → When a ticket is assigned to me is on. This tool only lists.',
    {
      query: z
        .string()
        .optional()
        .describe('Search text (identifier, title, description). Omit to list by assignee only.'),
      assignee: z
        .string()
        .optional()
        .describe('me, unassigned, all, a Linear user id, or a display name. Default: all when query is set, otherwise me.'),
      limit: z
        .number()
        .int()
        .positive()
        .max(250)
        .optional()
        .describe('Page size (default 40, max 250). Raise when truncated is true.'),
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
    'Get a Linear issue by uuid or identifier (ENG-123): description, comments, relations, parent/children, project, attachments. Default crushes redundant comments and huge pasted bodies (SmartCrusher-style; small unique tickets pass through). Pass include=full for the uncompressed vendor payload. To save a file, call linear_download_attachment with the attachment id or url (writes `.context/attachments/`; do not dump bytes into the tool result).',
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
    'Download a Linear file attachment into `.context/attachments/` using Account Linear auth. Pass the attachment uuid or uploads.linear.app URL from linear_get_issue. Returns the worktree-relative path — Read that file; do not dump bytes into chat.',
    {
      id: z.string().describe('Attachment uuid or upload URL from linear_get_issue.'),
      name: z.string().optional().describe('Optional filename override.'),
      repoPath: z
        .string()
        .optional()
        .describe('Workspace / worktree path. Omit on a worktree turn (uses cwd).'),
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
    'Create a Linear issue. Call linear_list_teams first. team is id/key/name; state is name/type/id; assignee is "me" or a user id. Pass parent (ENG-123 or uuid) to nest a spin-off under the current ticket.',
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
        .describe('Parent issue uuid or identifier (ENG-123) for a spin-off / sub-issue.'),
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
    'Create a Linear initiative (workspace goal that groups projects). Optional status: Proposed, Planned, Active, Completed, Canceled. owner is "me" or a user id. Dates are YYYY-MM-DD.',
    {
      name: z.string(),
      description: z.string().optional(),
      content: z.string().optional().describe('Long-form markdown body.'),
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
    'Create a Linear project. Call linear_list_teams first. Pass team and/or teams (id/key/name). Optional initiative (id or name from linear_list_initiatives) links after create. Dates are YYYY-MM-DD. lead is "me" or a user id.',
    {
      name: z.string(),
      team: z.string().optional().describe('Team id, key, or name.'),
      teams: z.array(z.string()).optional().describe('Additional teams (id/key/name).'),
      description: z.string().optional(),
      content: z.string().optional().describe('Long-form markdown body.'),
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
    'Create a milestone on a Linear project. project is name, id, or slug from linear_list_projects. Dates are YYYY-MM-DD.',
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
      .describe('blocks, blockedBy, related, duplicate, or duplicateOf (this issue\'s view).'),
    issue: z.string().describe('Related issue uuid or identifier (ENG-123).'),
  });

  server.tool(
    'linear_update_issue',
    'Update a Linear issue (uuid or ENG-123). Pass title, description, state, assignee, priority, cycle, labels, project, parent, and/or relations. Cycle/project/parent: name or id, or "none" to clear. labels replaces all names (pass [] to clear; get the issue first to keep existing). relations adds; removeRelations removes by type + issue. When reviewing a PR or ticket, wait until they type a next step before changing the ticket — do not ask_user after the review. The author is notified.',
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
        .describe('Cycle name, number, "current"/"active", or "none" to unschedule.'),
      labels: z
        .array(z.string())
        .optional()
        .describe('Replace all labels (names or ids). Empty array clears. Call linear_get_issue first to keep existing.'),
      project: z
        .string()
        .nullable()
        .optional()
        .describe('Project name, id, slug, or "none" to unassign.'),
      parent: z
        .string()
        .nullable()
        .optional()
        .describe('Parent issue uuid or identifier (ENG-123), or "none" to unset.'),
      relations: z
        .array(relationInputSchema)
        .optional()
        .describe('Add relations from this issue\'s view (blocks, blockedBy, related, duplicate, duplicateOf).'),
      removeRelations: z
        .array(relationInputSchema)
        .optional()
        .describe('Remove relations by type + related issue (uuid or ENG-123).'),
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
    'Add a markdown comment on a Linear issue (uuid or ENG-123). When reviewing a PR or ticket, show the draft in chat and wait until they type a next step — do not ask_user after the review. The author sees this immediately.',
    {
      id: z.string(),
      body: z.string(),
    },
    async (args) => {
      try {
        return text(await commentLinearIssue(args));
      } catch (err) {
        return fail(err);
      }
    },
  );
}
