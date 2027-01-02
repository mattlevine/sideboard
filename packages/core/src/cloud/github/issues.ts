/**
 * Sideboard's GitHub issue tools on the cloud host (docs/system/self-hosted-cloud.md
 * "GitHub issue tools"). The Mac runs them with `gh`; the host has no `gh` and no
 * checkout, so these are the same tools over REST, answering with the same
 * payloads: what GitHub says is put into the shape `gh --json` would give and
 * turned into a result by the Mac's own code (github-issue-shapes.ts).
 *
 * Nothing here decides who may call. {@link IssueGithub.write} judges every
 * write with the proxy's own policy, so no tool can change what `git` and the
 * API could not (issue-route.ts).
 */
import {
  collectGitHubIssueComments,
  parseGitHubIssueNumber,
  toGitHubIssue,
  toListedGitHubIssue,
  type GitHubIssue,
} from '../../integrations/github-issue-shapes.js';
import { formatGitHubSearchUpdatedSince, parseIssueSince } from '../../integrations/issue-since.js';
import type { IssueInfo } from '../../types/thread.js';
import { clampMcpIssueLimit, formatListedIssuesForMcp } from '../../mcp/issue-list.js';
import { formatGitHubIssuePayload, type McpIssueInclude } from '../../mcp/issue-payload.js';
import { Refused } from './http.js';
import { sameRepo } from './policy.js';

/** GitHub, as far as one call for one repository may reach it. */
export type IssueGithub = {
  /** `owner/name`: the workspace's one repository. */
  repo: string;
  /** A read, by path from the API root. */
  get(path: string): Promise<unknown>;
  /** A write under the repository, judged before it is sent. `tail`: the path after `/repos/<repo>/`. */
  write(method: 'POST' | 'PATCH', tail: string[], body: Record<string, unknown>): Promise<unknown>;
  /** The person's GitHub login, or null when the cloud cannot know it. */
  viewer(): Promise<string | null>;
};

export const PROJECTS_ARE_MAC_ONLY = 'GitHub Projects are Mac-only: a cloud chat does not read or change them.';
export const RELATIONS_ARE_MAC_ONLY = 'an issue’s parent and blocks / blockedBy relations are changed on the Mac: a cloud agent may not set them';

const MAX_TITLE = 256;
const MAX_BODY = 65_536;
const MAX_LABELS = 100;
/** 5,000 comments. `gh` reads them all; past this the answer says it is not whole. */
const COMMENT_PAGES = 50;
const LIST_PAGES = 10;
const LABEL_PAGES = 10;

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Rec) : {});
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

const bounded = (what: string, value: string, max: number): string => {
  if (value.length > max) throw new Error(`the ${what} is ${value.length} characters; GitHub takes at most ${max}`);
  return value;
};

/** A URL that names another repository is refused, not read as this one's number. */
function numberHere(gh: IssueGithub, id: string, kind: 'issue' | 'pull' = 'issue'): number {
  const url = /github\.com\/([^/\s]+\/[^/\s]+)\/(issues|pull)\/(\d+)/i.exec(id);
  if (url && !sameRepo(url[1]!, gh.repo)) throw new Error(`that is in ${url[1]}; this workspace reaches ${gh.repo} only`);
  const number = url && kind === 'pull' && url[2] === 'pull' ? Number(url[3]) : parseGitHubIssueNumber(id);
  if (!Number.isSafeInteger(number) || number <= 0) throw new Error(`GitHub issue id must be #123, a number, or an issue URL (got ${id.slice(0, 100)})`);
  return number;
}

/** A REST issue, as `gh issue list --json` names its fields. */
const row = (v: unknown) => {
  const i = rec(v);
  return { number: i.number, title: i.title, url: i.html_url, createdAt: i.created_at, updatedAt: i.updated_at, labels: i.labels, assignees: i.assignees };
};

/** An open issue of this repository, and not a pull request. A search query could name another repository. */
const ownIssue = (gh: IssueGithub, v: unknown): boolean => {
  const i = rec(v);
  if (i.pull_request || i.state !== 'open') return false;
  const from = /\/repos\/([^/]+\/[^/]+)$/.exec(str(i.repository_url));
  return !from || sameRepo(from[1]!, gh.repo);
};

const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(\[bot\])?$/;

type SearchArgs = { query?: string; assignee?: string; limit?: number; updatedSince?: string };

async function search(gh: IssueGithub, args: SearchArgs) {
  const page = clampMcpIssueLimit(args.limit);
  const since = args.updatedSince ? parseIssueSince(args.updatedSince) : undefined;
  const query = bounded('query', args.query?.trim() ?? '', 256);
  let who = args.assignee?.trim() || (query ? 'all' : 'me');
  let note: string | null = null;
  const key = () => who.toLowerCase();
  if (key() === 'me' || key() === '@me') {
    const login = await gh.viewer();
    if (login) who = login;
    else if (args.assignee) throw new Error('the cloud does not know your GitHub login here (the GitHub App belongs to an organization): pass assignee=<login>');
    else {
      who = 'all';
      note = 'The cloud does not know your GitHub login here (the GitHub App belongs to an organization), so this lists every open issue. Pass assignee=<login>.';
    }
  }
  const everyone = key() === 'all' || key() === '*';
  const nobody = key() === 'unassigned' || key() === 'none' || key() === 'null';
  const login = who.replace(/^@/, '');
  if (!everyone && !nobody && !LOGIN.test(login)) throw new Error('assignee must be me, unassigned, all, or a GitHub login');

  const want = page + 1;
  const found: IssueInfo[] = [];
  const searching = Boolean(query || since);
  const pages = searching ? Math.ceil(want / 100) : LIST_PAGES;
  let unread = false;
  for (let at = 1; at <= pages && found.length < want; at++) {
    let items: unknown[];
    if (searching) {
      const q = [`repo:${gh.repo}`, 'is:issue', 'is:open', query, since ? `updated:>=${formatGitHubSearchUpdatedSince(since)}` : '', nobody ? 'no:assignee' : everyone ? '' : `assignee:${login}`];
      items = list(rec(await gh.get(`search/issues?q=${encodeURIComponent(q.filter(Boolean).join(' '))}&per_page=100&page=${at}`)).items);
    } else {
      const by = everyone ? '' : `&assignee=${nobody ? 'none' : encodeURIComponent(login)}`;
      items = list(await gh.get(`repos/${gh.repo}/issues?state=open&sort=created&direction=desc&per_page=100&page=${at}${by}`));
    }
    found.push(...items.filter((i) => ownIssue(gh, i)).map((i) => toListedGitHubIssue(row(i))));
    unread = items.length === 100;
    if (!unread) break;
  }
  const issues = found.slice(0, want);
  const comments = since
    ? await collectGitHubIssueComments(
        { slug: gh.repo, since, issueIdentifiers: issues.map((i) => i.identifier), limit: want },
        async (path) => list(await gh.get(path)),
      )
    : undefined;
  const out = formatListedIssuesForMcp({ source: 'github', issues, since, comments }, page);
  // Pages full of pull requests can end the reading before the page of issues is full.
  if (unread && found.length < want) out.truncated = true;
  return note ? { ...out, hint: out.hint ? `${note} ${out.hint}` : note } : out;
}

/** A REST issue and its comments as `gh issue view --json` would give them. */
function shaped(raw: Rec, comments: Rec[]): GitHubIssue {
  const issue = toGitHubIssue({
    number: raw.number,
    title: raw.title,
    body: raw.body,
    url: raw.html_url,
    // As `gh` gives it.
    state: str(raw.state).toUpperCase(),
    labels: raw.labels,
    assignees: raw.assignees,
    comments: comments.map((c) => ({ id: c.node_id ?? c.id, body: c.body, url: c.html_url, createdAt: c.created_at, author: rec(c.user) })),
  });
  issue.projects = [];
  issue.projectsError = PROJECTS_ARE_MAC_ONLY;
  return issue;
}

/** Every comment, oldest first, up to the bound. `cut`: there are more. */
async function readComments(gh: IssueGithub, at: string): Promise<{ comments: Rec[]; cut: boolean }> {
  const comments: Rec[] = [];
  for (let page = 1; ; page++) {
    const items = list(await gh.get(`${at}/comments?per_page=100&page=${page}`));
    if (page > COMMENT_PAGES) return { comments, cut: items.length > 0 };
    comments.push(...items.map(rec));
    if (items.length < 100) return { comments, cut: false };
  }
}

async function readIssue(gh: IssueGithub, number: number): Promise<GitHubIssue> {
  const at = `repos/${gh.repo}/issues/${number}`;
  const raw = rec(await gh.get(at));
  const { comments, cut } = await readComments(gh, at);
  const issue = shaped(raw, comments);
  if (cut) issue.warning = `Incomplete: only the oldest ${comments.length} comments were read. The newer ones, and any attachment in them, are not here.`;
  return issue;
}

/**
 * The issue after a change GitHub has already accepted. A read that fails now
 * must not look like a failed change, or it is sent again: the answer is a
 * success, from what GitHub returned to the change itself.
 */
async function readBack(gh: IssueGithub, number: number, written: Rec, done: 'created' | 'updated'): Promise<GitHubIssue> {
  try {
    return await readIssue(gh, number);
  } catch (err) {
    const issue = shaped({ ...written, number }, []);
    issue.warning = `#${number} was ${done}, but reading it back failed (${(err as Error).message}), so its comments are not here. Do not send the change again; read it with github_get_issue.`;
    return issue;
  }
}

/** The repository's own names for these labels: like `gh`, a label it does not have is an error, not a new label. */
async function labelNames(gh: IssueGithub, wanted: string[]): Promise<string[]> {
  if (wanted.length === 0) return [];
  const have = new Map<string, string>();
  for (let page = 1; page <= LABEL_PAGES; page++) {
    const items = list(await gh.get(`repos/${gh.repo}/labels?per_page=100&page=${page}`));
    for (const item of items) have.set(str(rec(item).name).toLowerCase(), str(rec(item).name));
    if (items.length < 100) break;
  }
  return wanted.map((name) => {
    const found = have.get(name.toLowerCase());
    if (!found) throw new Error(`'${name.slice(0, 60)}' not found: ${gh.repo} has no label of that name`);
    return found;
  });
}

type UpdateArgs = { id: string; title?: string; body?: string; state?: string; labels?: string[]; project?: string | null; parent?: string | null; relations?: unknown[]; removeRelations?: unknown[] };

async function update(gh: IssueGithub, args: UpdateArgs): Promise<GitHubIssue> {
  // Refused before anything changes, so a call is never half done.
  if (args.project !== undefined) throw new Refused(403, PROJECTS_ARE_MAC_ONLY);
  if (args.parent !== undefined || args.relations?.length || args.removeRelations?.length) throw new Refused(403, RELATIONS_ARE_MAC_ONLY);
  const number = numberHere(gh, args.id);
  const title = args.title?.trim();
  const state = args.state?.trim().toLowerCase();
  if (!title && args.body === undefined && args.labels === undefined && !state) {
    throw new Error('github_update_issue needs at least one of title, body, state, labels, project, parent, relations, removeRelations');
  }
  if (state && !['open', 'reopen', 'closed', 'close'].includes(state)) throw new Error(`GitHub issue state must be open or closed (got ${args.state!.slice(0, 40)})`);
  if ((args.labels?.length ?? 0) > MAX_LABELS) throw new Error(`at most ${MAX_LABELS} labels`);
  const patch: Rec = {
    ...(title ? { title: bounded('title', title, MAX_TITLE) } : {}),
    ...(args.body !== undefined ? { body: bounded('body', args.body, MAX_BODY) } : {}),
    ...(args.labels !== undefined ? { labels: await labelNames(gh, args.labels.map((l) => l.trim()).filter(Boolean)) } : {}),
    ...(state ? { state: state.startsWith('clos') ? 'closed' : 'open' } : {}),
  };
  const written = rec(await gh.write('PATCH', ['issues', String(number)], patch));
  return readBack(gh, number, written, 'updated');
}

type CreateArgs = { title: string; body?: string; parent?: string };

async function create(gh: IssueGithub, args: CreateArgs): Promise<GitHubIssue> {
  const title = args.title.trim();
  if (!title) throw new Error('GitHub issue title is required');
  const parent = args.parent?.trim() ? numberHere(gh, args.parent.trim()) : null;
  const body = [parent ? `Spin-off of #${parent}.` : null, args.body?.trim() || null].filter(Boolean).join('\n\n');
  const made = rec(await gh.write('POST', ['issues'], { title: bounded('title', title, MAX_TITLE), ...(body ? { body: bounded('body', body, MAX_BODY) } : {}) }));
  return readBack(gh, Number(made.number), made, 'created');
}

type CommentArgs = { id: string; body: string; review?: 'comment' | 'approve' | 'request_changes' };

async function comment(gh: IssueGithub, args: CommentArgs) {
  const body = bounded('comment', args.body.trim(), MAX_BODY);
  if (!body) throw new Error(args.review ? 'GitHub PR comment body is required' : 'GitHub comment body is required');
  const number = numberHere(gh, args.id, args.review ? 'pull' : 'issue');
  // As `gh pr …`: only on a pull request.
  if (args.review) await gh.get(`repos/${gh.repo}/pulls/${number}`);
  if (args.review === 'approve' || args.review === 'request_changes') {
    const event = args.review === 'approve' ? 'APPROVE' : 'REQUEST_CHANGES';
    const made = rec(await gh.write('POST', ['pulls', String(number), 'reviews'], { event, body }));
    return { body, review: args.review, url: str(made.html_url) || undefined };
  }
  const made = rec(await gh.write('POST', ['issues', String(number), 'comments'], { body }));
  return { body, ...(args.review ? { review: args.review } : {}), url: str(made.html_url) || undefined };
}

/** One tool, its arguments already checked against its own schema. */
export async function runIssueTool(gh: IssueGithub, tool: string, args: Rec): Promise<unknown> {
  switch (tool) {
    case 'github_search_issues':
      return search(gh, args as SearchArgs);
    case 'github_get_issue':
      return formatGitHubIssuePayload(await readIssue(gh, numberHere(gh, str(args.id))), args.include as McpIssueInclude | undefined);
    case 'github_update_issue':
      return update(gh, args as UpdateArgs);
    case 'github_create_issue':
      return create(gh, args as CreateArgs);
    case 'github_comment':
      return comment(gh, args as CommentArgs);
    default:
      throw new Refused(404, `${tool.slice(0, 60)} is not served here`);
  }
}
