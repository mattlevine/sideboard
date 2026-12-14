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
  parseGitHubIssueNumber,
  resolveGitHubIssueRepo,
  updateGitHubIssue,
} from '../integrations/github-issues.js';
import {
  GITHUB_PR_WRITES,
  parseGitHubPullNumber,
  writeGitHubPullRequest,
  type GitHubPrWrite,
} from '../integrations/github-pr-comments.js';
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
import { resolveNotifyCallerThread } from '../orchestrator/notify-orchestrator.js';
import { basename, dirname } from 'node:path';
import { git } from '../git/run.js';
import { loadAppSettings, resolveProjectOutboundPolicy, type AppSettings } from '../store/app-settings.js';
import { strictestOutboundPolicy } from '../store/outbound-autonomy.js';
import {
  commentGate,
  finishCommentSend,
  type CommentGateResult,
  type CommentInput,
} from '../store/outbound-drafts.js';
import type { Thread } from '../types/thread.js';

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

const COMMENT_NEXT: Record<Exclude<CommentGateResult['action'], 'send'>, string> = {
  refuse: 'Nothing was posted. Do what the reason says, in one short message.',
  ask: 'Nothing was posted. Call ask_user with askUser exactly as returned, then stop. When the person answers, call this tool again with the same id and body.',
};

/** The calling Sideboard chat, or null outside one (an app outside Sideboard). */
function callerThread(): Thread | null {
  try {
    return resolveNotifyCallerThread();
  } catch {
    return null;
  }
}

/** The project a checkout belongs to: the main checkout behind a worktree, so its Settings → Projects entry matches. */
async function projectOf(path: string): Promise<string> {
  const common = await git(['rev-parse', '--path-format=absolute', '--git-common-dir'], path, {
    reject: false,
    timeoutMs: 5_000,
  });
  const dir = common.exitCode === 0 ? common.stdout.trim() : '';
  return dir && basename(dir) === '.git' ? dirname(dir) : resolveRepoRoot(path);
}

/**
 * Post a PR or issue comment through the autonomy dial (the `comment` setting;
 * `commentGate` in `outbound-drafts.ts`). The setting is the strictest of the
 * calling chat's project and, when `repoPath` names one, the destination's
 * project, so Never on the destination wins over the caller's Allow. Allow
 * and an approved draft call `send` and return its result unchanged;
 * otherwise nothing is sent and the result says why (and, under ask, what to ask).
 */
export async function postCommentThroughGate(
  comment: CommentInput,
  send: () => Promise<unknown>,
  opts: {
    repoPath?: string;
    thread?: Thread | null;
    settings?: Pick<AppSettings, 'projects' | 'defaults'>;
    home?: string;
  } = {},
) {
  const thread = opts.thread === undefined ? callerThread() : opts.thread;
  const projects = thread?.repoPath?.trim() ? [thread.repoPath.trim()] : [];
  const destination = opts.repoPath?.trim() || (projects.length ? '' : process.cwd());
  if (destination) projects.push(await projectOf(destination));
  const settings = opts.settings ?? loadAppSettings();
  const policy = strictestOutboundPolicy(projects.map((project) => resolveProjectOutboundPolicy('comment', project, settings)));
  const gate = commentGate({ policy, comment, worktreePath: thread?.worktreePath, home: opts.home });
  if (gate.action !== 'send') return text({ posted: false, ...gate, next: COMMENT_NEXT[gate.action] });
  let sent: unknown;
  try {
    sent = await send();
  } catch (err) {
    if (gate.draft) finishCommentSend(gate.draft, false, opts.home);
    throw err;
  }
  if (gate.draft) finishCommentSend(gate.draft, true, opts.home);
  return text(sent);
}

/**
 * `github_comment`: an issue comment, or with `review` a PR comment or
 * review, always through the comment setting (`postCommentThroughGate`). A
 * review's kind is part of its target, so its draft and answer never stand in
 * for a plain comment with the same text.
 */
export async function postGitHubComment(
  { id, body, review, repoPath }: { id: string; body: string; review?: GitHubPrWrite; repoPath?: string },
  opts: Parameters<typeof postCommentThroughGate>[2] = {},
) {
  try {
    const blocked = await cursorIssueBlock(repoPath);
    if (blocked) throw new Error(blocked);
    const number = review ? parseGitHubPullNumber(id) : parseGitHubIssueNumber(id);
    const { slug } = await resolveGitHubIssueRepo(repoPath);
    const what = review && review !== 'comment' ? ` (${GITHUB_PR_WRITES[review].label})` : '';
    return await postCommentThroughGate(
      { service: 'github', target: `${slug ?? ''}#${number}${what}`, pr: number, repo: slug ?? '', body },
      () => (review ? writeGitHubPullRequest({ id, body, review }, { repoPath }) : commentGitHubIssue({ id, body }, { repoPath })),
      { repoPath, ...opts },
    );
  } catch (err) {
    return fail(err);
  }
}

const repoPathSchema = z
  .string()
  .optional()
  .describe('Workspace / worktree path. Omit on a worktree turn (uses cwd).');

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
    'Search or list open GitHub issues in this repo via Account gh. A Cursor origin returns unavailableReason — Origin has no issue tracker. An Entire origin does the same — tickets there are Trails (`entire trail`), not GitHub Issues. Default 40; pass query and/or limit (max 250) when truncated. assignee: me, unassigned, all, or a login. Pass updatedSince for new/updated tickets and new comments (e.g. “any updates since yesterday?”). A ticket newly assigned to you opens a workspace only when Settings → Advanced → When a ticket is assigned to me is on. This tool only lists.',
    {
      query: z
        .string()
        .optional()
        .describe('Search text (title, body, identifiers). Omit to list by assignee only.'),
      assignee: z
        .string()
        .optional()
        .describe('me, unassigned, all, or a GitHub login. Default: all when query is set, otherwise me.'),
      limit: z
        .number()
        .int()
        .positive()
        .max(250)
        .optional()
        .describe('Page size (default 40, max 250). Raise when truncated is true.'),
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
    'List open GitHub Projects for the signed-in user and this repo owner (title, number, id). Pass a title as project on github_update_issue. If GitHub says the token is missing read:project, run `gh auth refresh -s read:project`.',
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
    'Get a GitHub issue (#123 or URL): body, comments, state, projects, attachments. Re-fetch to read new comments. projectsError means GitHub refused Projects (usually missing read:project — run `gh auth refresh -s read:project`). Default crushes redundant comments and huge pasted bodies (SmartCrusher-style; small unique tickets pass through). Pass include=full for the uncompressed vendor payload. Uses Account gh. To save a file, call github_download_attachment with the attachment URL (writes `.context/attachments/`; do not dump bytes into the tool result).',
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
    'Download a GitHub issue file (github.com/user-attachments/… or githubusercontent.com) into `.context/attachments/` using Account gh. Pass the URL from github_get_issue attachments. Returns the worktree-relative path — Read that file; do not dump bytes into chat.',
    {
      url: z.string().describe('Attachment URL from github_get_issue.'),
      name: z.string().optional().describe('Optional filename override.'),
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
    'Add a markdown comment on a GitHub issue (#123 or URL), or on a pull request with review: comment (a PR comment), approve, or request_changes (a submitted review). Uses Account gh and follows the project\'s comment setting. Post PR comments and reviews only through this tool, never shell `gh pr comment` / `gh pr review`. ' +
      REVIEW_WRITE_RULE,
    {
      id: z.string(),
      body: z.string(),
      review: z
        .enum(['comment', 'approve', 'request_changes'])
        .optional()
        .describe('On a pull request (#12 or its URL): comment, approve, or request_changes. Omit for an issue comment.'),
      repoPath: repoPathSchema,
    },
    async (input) => postGitHubComment(input),
  );

  const relationInputSchema = z.object({
    type: z.string().describe('blocks or blockedBy (this issue\'s view).'),
    issue: z.string().describe('Related issue #123 or URL.'),
  });

  server.tool(
    'github_update_issue',
    'Update a GitHub issue (#123). Pass title, body, state (open|closed), labels, project, parent, and/or relations. labels replaces all names (pass [] to clear). project is a Project title, or "none" to remove. parent is #123 or "none". relations adds blockedBy/blocks; removeRelations drops them (`gh` 2.94+). ' + REVIEW_WRITE_RULE,
    {
      id: z.string(),
      title: z.string().optional(),
      body: z.string().optional(),
      state: z.string().optional().describe('open or closed'),
      labels: z
        .array(z.string())
        .optional()
        .describe('Replace all labels. Empty array clears. Call github_get_issue first to keep existing.'),
      project: z
        .string()
        .nullable()
        .optional()
        .describe('GitHub Project title, or "none" to remove current projects.'),
      parent: z
        .string()
        .nullable()
        .optional()
        .describe('Parent issue #123 or URL, or "none" to unset.'),
      relations: z
        .array(relationInputSchema)
        .optional()
        .describe('Add blockedBy or blocks relations (issue #123 or URL).'),
      removeRelations: z
        .array(relationInputSchema)
        .optional()
        .describe('Remove blockedBy or blocks relations.'),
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
    'Create a GitHub issue. Pass parent (#123) to mark a spin-off in the body.',
    {
      title: z.string(),
      body: z.string().optional(),
      parent: z.string().optional().describe('Parent issue #123 or URL for a spin-off.'),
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
