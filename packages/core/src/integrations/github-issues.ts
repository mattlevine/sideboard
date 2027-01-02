import { ghRepoSelectArgs, resolveGithubRepoSlug, resolveRepoRoot } from '../git/worktree.js';
import { gh } from '../git/run.js';
import type { IssueActivityComment, IssueInfo } from '../types/thread.js';
import {
  collectGitHubIssueComments,
  parseGitHubIssueNumber,
  toGitHubIssue,
  type GitHubIssue,
} from './github-issue-shapes.js';
import {
  listGitHubIssueProjectNames,
  readGitHubIssueProjects,
} from './github-projects.js';

export {
  parseGitHubIssueNumber,
  type GitHubIssue,
  type GitHubIssueComment,
} from './github-issue-shapes.js';
export { downloadGitHubIssueAttachment } from './github-issue-attachments.js';
export {
  githubProjectsOnIssue,
  listGitHubProjects,
  type GitHubProject,
  type GitHubProjectRef,
} from './github-projects.js';

export function requireGhOk(
  result: { stdout: string; stderr: string; exitCode: number },
  label: string,
): string {
  if (result.exitCode !== 0) {
    const detail = (result.stderr || result.stdout).trim() || 'gh failed';
    throw new Error(`${label}: ${detail}`);
  }
  return result.stdout;
}

export async function resolveGitHubIssueRepo(
  repoPath?: string | null,
): Promise<{ cwd: string; slug: string | null; repoArgs: string[] }> {
  const cwd = await resolveRepoRoot((repoPath ?? '').trim() || process.cwd());
  const slug = await resolveGithubRepoSlug(cwd);
  return { cwd, slug, repoArgs: slug ? ghRepoSelectArgs(slug) : [] };
}

export function toGitHubIssueInfo(issue: GitHubIssue): IssueInfo {
  return {
    id: issue.id,
    identifier: issue.identifier,
    title: issue.title,
    url: issue.url,
    labels: issue.labels,
    provider: 'github',
    assignee: issue.assignees[0],
    assignees: issue.assignees.length ? issue.assignees : undefined,
    ...(issue.projects?.length ? { projects: issue.projects } : {}),
  };
}

/**
 * Repo issue comments created at/after `since`. Pass `issueIdentifiers` (#12)
 * to keep only comments on that inbox page — paginated REST, not N issue views.
 * An empty allowlist means no comments (do not fall through to the whole repo).
 */
export async function listGitHubIssueCommentsSince(opts: {
  since: string;
  repoPath?: string | null;
  issueIdentifiers?: string[];
  limit?: number;
}): Promise<IssueActivityComment[]> {
  const { cwd, slug } = await resolveGitHubIssueRepo(opts.repoPath);
  if (!slug) return [];
  return collectGitHubIssueComments({ ...opts, slug }, async (path) => {
    const result = await gh(['api', path], cwd, { reject: false });
    if (result.exitCode !== 0 || !result.stdout.trim()) return null;
    try {
      const parsed: unknown = JSON.parse(result.stdout);
      return Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  });
}

export async function getGitHubIssue(
  id: string,
  opts?: { repoPath?: string | null },
): Promise<GitHubIssue> {
  const number = parseGitHubIssueNumber(id);
  const { cwd, repoArgs } = await resolveGitHubIssueRepo(opts?.repoPath);
  const stdout = requireGhOk(
    await gh(
      [
        'issue',
        'view',
        String(number),
        ...repoArgs,
        '--json',
        'number,title,body,url,state,labels,assignees,comments,author',
      ],
      cwd,
      { reject: false },
    ),
    `GitHub issue ${number}`,
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`GitHub issue ${number}: gh returned non-JSON`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`GitHub issue not found: #${number}`);
  }
  const issue = toGitHubIssue(parsed as Record<string, unknown>);
  const projects = await readGitHubIssueProjects(number, cwd, repoArgs);
  issue.projects = projects.projects;
  if (projects.error) issue.projectsError = projects.error;
  return issue;
}

export async function commentGitHubIssue(
  input: { id: string; body: string },
  opts?: { repoPath?: string | null },
): Promise<{ id?: string; url?: string; body: string }> {
  const number = parseGitHubIssueNumber(input.id);
  const body = input.body.trim();
  if (!body) throw new Error('GitHub comment body is required');
  const { cwd, repoArgs } = await resolveGitHubIssueRepo(opts?.repoPath);
  const stdout = requireGhOk(
    await gh(
      ['issue', 'comment', String(number), ...repoArgs, '--body', body],
      cwd,
      { reject: false },
    ),
    `GitHub comment on #${number}`,
  );
  const url = stdout.trim().split(/\s+/).find((part) => /^https?:\/\//i.test(part));
  return { body, url };
}

export interface GitHubIssueRelationInput {
  type: string;
  /** Related issue #123 or URL. */
  issue: string;
}

function isGitHubNoneToken(value: string | null | undefined): boolean {
  if (value == null) return true;
  const s = value.trim();
  return !s || /^(none|clear|unschedule|null)$/i.test(s);
}

/** Map this-issue-view type to `gh issue edit` add/remove flags. */
export function githubRelationEditFlag(type: string, remove = false): string {
  const s = type.trim().toLowerCase().replace(/[\s_-]+/g, '');
  if (s === 'blockedby' || s === 'blocked' || s === 'dependson') {
    return remove ? '--remove-blocked-by' : '--add-blocked-by';
  }
  if (s === 'blocks' || s === 'blocking') {
    return remove ? '--remove-blocking' : '--add-blocking';
  }
  throw new Error(
    `GitHub relation type must be blocks or blockedBy (got ${type}). Parent is a separate parent= field.`,
  );
}

function labelsEqual(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export async function updateGitHubIssue(
  input: {
    id: string;
    title?: string;
    body?: string;
    state?: string;
    /** Replace all labels. Empty array clears. */
    labels?: string[];
    /** Project title, or "none" to remove current projects. */
    project?: string | null;
    /** Parent issue #123 or URL, or "none" to unset. */
    parent?: string | null;
    /** Add blockedBy / blocks relations. */
    relations?: GitHubIssueRelationInput[];
    /** Remove blockedBy / blocks relations. */
    removeRelations?: GitHubIssueRelationInput[];
  },
  opts?: { repoPath?: string | null },
): Promise<GitHubIssue> {
  const number = parseGitHubIssueNumber(input.id);
  const title = input.title?.trim();
  const body = input.body;
  const state = input.state?.trim().toLowerCase();
  const addRelations = input.relations?.length ? input.relations : undefined;
  const removeRelations = input.removeRelations?.length ? input.removeRelations : undefined;
  const hasEditFields =
    Boolean(title) ||
    body !== undefined ||
    input.labels !== undefined ||
    input.project !== undefined ||
    input.parent !== undefined ||
    Boolean(addRelations) ||
    Boolean(removeRelations);
  if (!hasEditFields && !state) {
    throw new Error(
      'github_update_issue needs at least one of title, body, state, labels, project, parent, relations, removeRelations',
    );
  }
  const { cwd, repoArgs } = await resolveGitHubIssueRepo(opts?.repoPath);
  if (state === 'closed' || state === 'close') {
    requireGhOk(
      await gh(['issue', 'close', String(number), ...repoArgs], cwd, { reject: false }),
      `GitHub close #${number}`,
    );
  } else if (state === 'open' || state === 'reopen') {
    requireGhOk(
      await gh(['issue', 'reopen', String(number), ...repoArgs], cwd, { reject: false }),
      `GitHub reopen #${number}`,
    );
  } else if (state) {
    throw new Error(`GitHub issue state must be open or closed (got ${input.state})`);
  }
  const args = ['issue', 'edit', String(number), ...repoArgs];
  if (title) args.push('--title', title);
  if (body !== undefined) args.push('--body', body);
  if (input.labels !== undefined) {
    const existing = await getGitHubIssue(String(number), opts);
    const desired = input.labels.map((name) => name.trim()).filter(Boolean);
    const add = desired.filter((name) => !existing.labels.some((cur) => labelsEqual(cur, name)));
    const remove = existing.labels.filter((cur) => !desired.some((name) => labelsEqual(cur, name)));
    if (add.length) args.push('--add-label', add.join(','));
    if (remove.length) args.push('--remove-label', remove.join(','));
  }
  if (input.project !== undefined) {
    const current = await listGitHubIssueProjectNames(number, cwd, repoArgs);
    if (isGitHubNoneToken(input.project)) {
      for (const name of current) args.push('--remove-project', name);
    } else {
      const wanted = (input.project ?? '').trim();
      if (!current.some((name) => labelsEqual(name, wanted))) {
        args.push('--add-project', wanted);
      }
      for (const name of current) {
        if (!labelsEqual(name, wanted)) args.push('--remove-project', name);
      }
    }
  }
  if (input.parent !== undefined) {
    if (isGitHubNoneToken(input.parent)) {
      args.push('--remove-parent');
    } else {
      args.push('--parent', String(parseGitHubIssueNumber(input.parent ?? '')));
    }
  }
  for (const rel of removeRelations ?? []) {
    args.push(githubRelationEditFlag(rel.type, true), String(parseGitHubIssueNumber(rel.issue)));
  }
  for (const rel of addRelations ?? []) {
    args.push(githubRelationEditFlag(rel.type, false), String(parseGitHubIssueNumber(rel.issue)));
  }
  const editChanged = args.length > 3 + repoArgs.length;
  if (editChanged) {
    requireGhOk(await gh(args, cwd, { reject: false }), `GitHub edit #${number}`);
  }
  return getGitHubIssue(String(number), opts);
}

export async function createGitHubIssue(
  input: { title: string; body?: string; parent?: string },
  opts?: { repoPath?: string | null },
): Promise<GitHubIssue> {
  const title = input.title.trim();
  if (!title) throw new Error('GitHub issue title is required');
  const parent = input.parent?.trim();
  const parentNumber = parent ? parseGitHubIssueNumber(parent) : null;
  const bodyParts = [
    parentNumber ? `Spin-off of #${parentNumber}.` : null,
    input.body?.trim() || null,
  ].filter(Boolean);
  const { cwd, repoArgs } = await resolveGitHubIssueRepo(opts?.repoPath);
  const args = ['issue', 'create', ...repoArgs, '--title', title];
  if (bodyParts.length) args.push('--body', bodyParts.join('\n\n'));
  const created = await gh([...args, '--json', 'number,url,title'], cwd, { reject: false });
  if (created.exitCode === 0 && created.stdout.trim()) {
    try {
      const parsed = JSON.parse(created.stdout) as { number?: number };
      if (parsed.number) return getGitHubIssue(String(parsed.number), opts);
    } catch {
      /* fall through to URL parse */
    }
  }
  const fallback = created.exitCode === 0 ? created : await gh(args, cwd, { reject: false });
  const stdout = requireGhOk(fallback, 'GitHub create issue');
  const url = stdout.trim().match(/https?:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/(\d+)/i);
  if (url?.[1]) return getGitHubIssue(url[1], opts);
  throw new Error(`GitHub create issue: could not parse issue from ${stdout.trim() || 'empty output'}`);
}
