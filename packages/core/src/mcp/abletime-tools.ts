import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  commentAbleTimeTask,
  createAbleTimeTask,
  downloadAbleTimeAttachment,
  ensureAbleTimeTask,
  getAbleTimeOrientation,
  getAbleTimeTask,
  listAbleTimeProjects,
  listAbleTimeTasks,
  searchAbleTimeTasks,
  toAbleTimeIssueInfo,
  updateAbleTimeTask,
  type AbleTimeTask,
} from '../integrations/abletime.js';
import {
  issueMatchesUpdatedSince,
  parseIssueSince,
  previewIssueCommentBody,
} from '../integrations/issue-since.js';
import {
  formatListedIssuesForMcp,
  mcpIssueUpdatedSinceSchema,
  mcpJson,
} from './issue-list.js';
import { formatAbleTimeTaskPayload, mcpIssueIncludeSchema } from './issue-payload.js';

function text(payload: unknown, isError = false) {
  return mcpJson(payload, isError);
}

function fail(err: unknown) {
  return text(
    { error: err instanceof Error ? err.message : String(err) },
    true,
  );
}

function formatAbleTimeTaskList(tasks: AbleTimeTask[], updatedSince?: string) {
  if (!updatedSince) return { issues: tasks.map(toAbleTimeIssueInfo) };
  const since = parseIssueSince(updatedSince);
  const issues = tasks
    .map(toAbleTimeIssueInfo)
    .filter((issue) => issueMatchesUpdatedSince(issue, since));
  const keep = new Set(issues.map((issue) => issue.identifier));
  const sinceMs = Date.parse(since);
  const comments = tasks.flatMap((task) => {
    if (!keep.has(task.identifier)) return [];
    return task.comments
      .filter((comment) => {
        const at = comment.createdAt ? Date.parse(comment.createdAt) : Number.NaN;
        return !Number.isFinite(at) || !Number.isFinite(sinceMs) || at >= sinceMs;
      })
      .map((comment) => ({
        identifier: task.identifier,
        title: task.title,
        ...(comment.user ? { author: comment.user } : {}),
        ...(comment.createdAt ? { createdAt: comment.createdAt } : {}),
        body: previewIssueCommentBody(comment.body),
        ...(comment.url ? { url: comment.url } : {}),
      }));
  });
  return formatListedIssuesForMcp(
    { source: 'abletime', issues, since, comments },
    Math.max(issues.length, 1),
  );
}

export const ABLETIME_MCP_TOOL_NAMES = [
  'abletime_orientation',
  'abletime_list_projects',
  'abletime_list_tasks',
  'abletime_search_tasks',
  'abletime_get_task',
  'abletime_download_attachment',
  'abletime_comment',
  'abletime_update_task',
  'abletime_create_task',
  'abletime_ensure_task',
] as const;

/**
 * AbleTime tools on the Sideboard MCP server (Account personal access token).
 * Hosted AbleTime MCP is at POST https://track.abletime.com/api/public/v2/mcp.
 */
export function registerAbleTimeTools(server: McpServer): void {
  server.tool(
    'abletime_orientation',
    'Call first when using AbleTime — resolve the viewer and existing projects before create/update. Returns viewer, active tasks, and projects. Do not invent projects or people.',
    {},
    async () => {
      try {
        const orientation = await getAbleTimeOrientation();
        return text({
          viewer: orientation.viewer,
          projects: orientation.projects,
          tasks: orientation.tasks.map(toAbleTimeIssueInfo),
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'abletime_list_projects',
    'List AbleTime projects (and categories). Use a project id on create/ensure.',
    {},
    async () => {
      try {
        return text({ projects: await listAbleTimeProjects() });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'abletime_list_tasks',
    'List open AbleTime tasks (excludes done/archived). Optional projectId filter. Pass updatedSince for tasks updated since then and any comments on that page.',
    { projectId: z.string().optional(), updatedSince: mcpIssueUpdatedSinceSchema },
    async ({ projectId, updatedSince }) => {
      try {
        const tasks = await listAbleTimeTasks({ projectId });
        return text(formatAbleTimeTaskList(tasks, updatedSince));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'abletime_search_tasks',
    'Search AbleTime tasks by text, reference, or tag. Pass updatedSince for tasks updated since then and any comments on that page.',
    { query: z.string(), updatedSince: mcpIssueUpdatedSinceSchema },
    async ({ query, updatedSince }) => {
      try {
        const tasks = await searchAbleTimeTasks(query);
        return text(formatAbleTimeTaskList(tasks, updatedSince));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'abletime_get_task',
    'Get one AbleTime task by id or reference (e.g. CRM-232): description, state, project, comments, attachments. Read before update_task or comment when a description exists — do not change from the title alone. Re-fetch to read new comments. Default crushes redundant comments and huge pasted bodies (SmartCrusher-style; small unique tickets pass through). Pass include=full for the uncompressed vendor payload. To save a file, call abletime_download_attachment with the attachment id or url (writes `.context/attachments/`; do not dump bytes into the tool result).',
    { id: z.string(), include: mcpIssueIncludeSchema },
    async ({ id, include }) => {
      try {
        return text(formatAbleTimeTaskPayload(await getAbleTimeTask(id), include));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'abletime_download_attachment',
    'Download an AbleTime task file into `.context/attachments/` using Account AbleTime auth. Pass the attachment id or URL from abletime_get_task. Returns the worktree-relative path — Read that file; do not dump bytes into chat.',
    {
      id: z.string().describe('Attachment id or URL from abletime_get_task.'),
      name: z.string().optional().describe('Optional filename override.'),
      repoPath: z
        .string()
        .optional()
        .describe('Workspace / worktree path. Omit on a worktree turn (uses cwd).'),
    },
    async ({ id, name, repoPath }) => {
      try {
        return text(await downloadAbleTimeAttachment({ id, name }, { destPath: repoPath }));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'abletime_comment',
    'Add a markdown comment on an AbleTime task (id or CRM-232). When reviewing a PR or ticket, show the draft in chat and wait until they type a next step — do not ask_user after the review. The author sees this immediately.',
    { id: z.string(), body: z.string() },
    async (args) => {
      try {
        return text(await commentAbleTimeTask(args));
      } catch (err) {
        return fail(err);
      }
    },
  );

  const relationInputSchema = z.object({
    type: z.string().describe('blockedBy (this waits on issue) or blocks (issue waits on this).'),
    issue: z.string().describe('Related task id or reference (CRM-232).'),
  });

  server.tool(
    'abletime_update_task',
    'Update an AbleTime task (id or CRM-232). Call abletime_get_task first when a description exists. Pass title, description, state, labels, project, parent, and/or relations. labels replaces tags — use tags that already exist on the project. project is name or id (tasks stay in a project; do not invent one). parent is CRM-232 or "none". relations sets the wait-on dependency (blockedBy/blocks); removeRelations clears it. When reviewing a PR or ticket, wait until they type a next step before changing the task — do not ask_user after the review. The author is notified.',
    {
      id: z.string(),
      title: z.string().optional(),
      description: z.string().optional(),
      state: z.string().optional(),
      labels: z
        .array(z.string())
        .optional()
        .describe('Replace tags/labels. Empty array clears when the host accepts it.'),
      project: z
        .string()
        .nullable()
        .optional()
        .describe('Project name or id. AbleTime tasks stay in a project.'),
      parent: z
        .string()
        .nullable()
        .optional()
        .describe('Parent task id or reference (CRM-232), or "none" to unset.'),
      relations: z
        .array(relationInputSchema)
        .optional()
        .describe('Set a wait-on dependency: blockedBy or blocks.'),
      removeRelations: z
        .array(relationInputSchema)
        .optional()
        .describe('Clear a wait-on dependency.'),
    },
    async (args) => {
      try {
        const task = await updateAbleTimeTask(args);
        return text({
          ...toAbleTimeIssueInfo(task),
          description: task.description,
          state: task.state,
        });
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'abletime_create_task',
    'Create an AbleTime task in a project that already exists. Call abletime_orientation or abletime_list_projects first; do not invent a project or category. Pass parent (CRM-232) for a spin-off. New tasks start in todo (or backlog).',
    {
      title: z.string(),
      description: z.string().optional(),
      projectId: z.string().optional(),
      categoryId: z.string().optional(),
      state: z.enum(['backlog', 'todo']).optional(),
      parent: z
        .string()
        .optional()
        .describe('Parent task id or reference (CRM-232) for a spin-off.'),
    },
    async (args) => {
      try {
        return text(toAbleTimeIssueInfo(await createAbleTimeTask(args)));
      } catch (err) {
        return fail(err);
      }
    },
  );

  server.tool(
    'abletime_ensure_task',
    'Find or create an AbleTime task for this work, then create_workspace with sourceType=ticket.',
    {
      title: z.string(),
      description: z.string().optional(),
      projectId: z.string().optional(),
      categoryId: z.string().optional(),
    },
    async (args) => {
      try {
        const task = await ensureAbleTimeTask(args);
        return text({ ...toAbleTimeIssueInfo(task), created: task.created });
      } catch (err) {
        return fail(err);
      }
    },
  );
}
