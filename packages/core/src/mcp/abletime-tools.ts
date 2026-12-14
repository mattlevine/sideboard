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
    'Returns the AbleTime viewer, active tasks, and projects to use on create and update.',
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
    'List AbleTime projects and categories.',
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
    'List open AbleTime tasks (not done or archived), optionally in one project.',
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
    'Search AbleTime tasks by text, reference, or tag.',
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
    'Get an AbleTime task (id or CRM-232): description, state, project, comments, attachments.',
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
    'Download an AbleTime attachment into `.context/attachments/`. Returns its worktree-relative path.',
    {
      id: z.string().describe('Attachment id or URL from abletime_get_task.'),
      name: z.string().optional().describe('Filename override.'),
      repoPath: z
        .string()
        .optional()
        .describe('Worktree path; default cwd.'),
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
    'Add a markdown comment on an AbleTime task (id or CRM-232). ' + REVIEW_WRITE_RULE,
    { id: z.string(), body: z.string() },
    async (args) => {
      try {
        return mcpJson(await commentAbleTimeTask(args));
      } catch (err) {
        return fail(err);
      }
    },
  );

  const relationInputSchema = z.object({
    type: z.string().describe('blockedBy (this waits on issue) or blocks (issue waits on this).'),
    issue: z.string().describe('Task id or CRM-232.'),
  });

  server.tool(
    'abletime_update_task',
    'Update an AbleTime task (id or CRM-232). Returns the updated task. ' + REVIEW_WRITE_RULE,
    {
      id: z.string(),
      title: z.string().optional(),
      description: z.string().optional(),
      state: z.string().optional(),
      labels: z
        .array(z.string())
        .optional()
        .describe('Replaces tags with existing project tags; [] clears if the host allows.'),
      project: z
        .string()
        .nullable()
        .optional()
        .describe('Project name or id; cannot be cleared.'),
      parent: z
        .string()
        .nullable()
        .optional()
        .describe('Task id or CRM-232, or "none".'),
      relations: z
        .array(relationInputSchema)
        .optional(),
      removeRelations: z
        .array(relationInputSchema)
        .optional(),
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
    'Create an AbleTime task in an existing project and category. New tasks start in todo or backlog.',
    {
      title: z.string(),
      description: z.string().optional(),
      projectId: z.string().optional(),
      categoryId: z.string().optional(),
      state: z.enum(['backlog', 'todo']).optional(),
      parent: z
        .string()
        .optional()
        .describe('Parent task id or CRM-232: marks this a spin-off.'),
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
    'Find or create an AbleTime task. Returns it with created.',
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
