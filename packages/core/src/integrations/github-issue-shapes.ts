/**
 * GitHub issue shapes with no `gh` and no network, shared by the Mac's tools
 * (github-issues.ts) and the cloud host's (cloud/github/issues.ts): what a
 * payload is turned into is one piece of code, so both answer alike.
 */
import type { IssueActivityComment, IssueInfo } from '../types/thread.js';
import { extractGitHubIssueAttachments } from './github-issue-attachments.js';
import type { GitHubProjectRef } from './github-projects.js';
import type { IssueVendorAttachment } from './issue-attachments.js';
import { previewIssueCommentBody } from './issue-since.js';

export interface GitHubIssueComment {
  id?: string;
  body: string;
  url?: string;
  createdAt?: string;
  author?: string;
}

export interface GitHubIssue {
  id: string;
  identifier: string;
  number: number;
  title: string;
  url: string;
  body?: string;
  state?: string;
  labels: string[];
  assignees: string[];
  comments: GitHubIssueComment[];
  attachments: IssueVendorAttachment[];
  /** GitHub Projects this issue is on. Empty when it is on none. */
  projects?: GitHubProjectRef[];
  /** Set when `gh` refused project fields (usually a missing `read:project` scope). */
  projectsError?: string;
  /** What this answer lacks, or what has already happened, said to the caller. */
  warning?: string;
}

export function parseGitHubIssueNumber(id: string): number {
  const trimmed = id.trim();
  if (!trimmed) throw new Error('GitHub issue id is required (#123 or a URL)');
  const url = trimmed.match(/github\.com\/[^/]+\/[^/]+\/issues\/(\d+)/i);
  if (url) return Number(url[1]);
  const prefixed = trimmed.match(/^gh-(\d+)$/i);
  if (prefixed) return Number(prefixed[1]);
  const bare = trimmed.match(/^#?(\d+)$/);
  if (bare) return Number(bare[1]);
  throw new Error(`GitHub issue id must be #123, a number, or an issue URL (got ${trimmed})`);
}

function mapLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => (typeof item === 'string' ? item : String((item as { name?: string })?.name ?? '')))
    .map((name) => name.trim())
    .filter(Boolean);
}

function mapAssignees(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) =>
      typeof item === 'string' ? item : String((item as { login?: string })?.login ?? ''),
    )
    .map((login) => login.trim())
    .filter(Boolean);
}

function mapComments(raw: unknown): GitHubIssueComment[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => {
      const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
      if (!rec) return null;
      const body = typeof rec.body === 'string' ? rec.body : '';
      const authorRec =
        rec.author && typeof rec.author === 'object'
          ? (rec.author as { login?: string })
          : null;
      const comment: GitHubIssueComment = {
        body,
        id: rec.id != null ? String(rec.id) : undefined,
        url: typeof rec.url === 'string' ? rec.url : undefined,
        createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : undefined,
        author: authorRec?.login?.trim() || undefined,
      };
      return comment;
    })
    .filter((item): item is GitHubIssueComment => Boolean(item));
}

export function toGitHubIssue(raw: Record<string, unknown>): GitHubIssue {
  const number = Number(raw.number);
  if (!Number.isFinite(number) || number <= 0) {
    throw new Error('GitHub issue response was missing a number');
  }
  const assignees = mapAssignees(raw.assignees);
  const comments = mapComments(raw.comments);
  const issue: GitHubIssue = {
    id: `gh-${number}`,
    identifier: `#${number}`,
    number,
    title: String(raw.title ?? ''),
    url: String(raw.url ?? ''),
    body: typeof raw.body === 'string' && raw.body.trim() ? raw.body : undefined,
    state: typeof raw.state === 'string' ? raw.state : undefined,
    labels: mapLabels(raw.labels),
    assignees,
    comments,
    attachments: [],
  };
  issue.attachments = extractGitHubIssueAttachments(issue);
  return issue;
}

/**
 * One row of `gh issue list --json number,title,url,labels,assignees,createdAt,updatedAt`.
 * `projects` is the caller's to add, which knows whether it read them.
 */
export function toListedGitHubIssue(raw: unknown): IssueInfo {
  const item = raw as {
    number?: number;
    title?: string;
    url?: string;
    createdAt?: string;
    updatedAt?: string;
    labels?: unknown;
    assignees?: unknown;
  };
  const number = Number(item.number);
  const identifier = Number.isFinite(number) ? `#${number}` : String(item.title ?? '');
  const assignees = mapAssignees(item.assignees);
  const createdAt = item.createdAt?.trim() || undefined;
  const updatedAt = item.updatedAt?.trim() || undefined;
  return {
    id: Number.isFinite(number) ? `gh-${number}` : identifier,
    identifier,
    title: String(item.title ?? ''),
    url: String(item.url ?? ''),
    labels: mapLabels(item.labels),
    provider: 'github',
    assignee: assignees[0],
    assignees,
    ...(createdAt ? { createdAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

function issueNumberFromApiUrl(url: string): number | null {
  const match = url.match(/\/issues\/(\d+)(?:\b|$)/i);
  if (!match) return null;
  const number = Number(match[1]);
  return Number.isFinite(number) && number > 0 ? number : null;
}

const GITHUB_ISSUE_COMMENTS_PAGE_SIZE = 100;
const GITHUB_ISSUE_COMMENTS_MAX_PAGES = 5;

function parseGitHubIssueCommentNode(
  item: unknown,
  allowed: Set<number> | null,
): IssueActivityComment | null {
  const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : null;
  if (!rec) return null;
  const issueUrl = typeof rec.issue_url === 'string' ? rec.issue_url : '';
  const number = issueNumberFromApiUrl(issueUrl);
  if (number == null) return null;
  if (allowed && !allowed.has(number)) return null;
  const body = previewIssueCommentBody(typeof rec.body === 'string' ? rec.body : '');
  const user =
    rec.user && typeof rec.user === 'object'
      ? String((rec.user as { login?: string }).login ?? '').trim()
      : '';
  const createdAt =
    typeof rec.created_at === 'string'
      ? rec.created_at
      : typeof rec.createdAt === 'string'
        ? rec.createdAt
        : undefined;
  const url = typeof rec.html_url === 'string' ? rec.html_url : undefined;
  return {
    identifier: `#${number}`,
    ...(user ? { author: user } : {}),
    ...(createdAt ? { createdAt } : {}),
    body,
    ...(url ? { url } : {}),
  };
}

/**
 * Repo issue comments created at/after `since`, page by page from the REST
 * list. `page` answers one path under the repo, or null to stop there.
 */
export async function collectGitHubIssueComments(
  opts: { slug: string; since: string; issueIdentifiers?: string[]; limit?: number },
  page: (path: string) => Promise<unknown[] | null>,
): Promise<IssueActivityComment[]> {
  const limit = Math.max(1, Math.min(250, opts.limit ?? 200));
  const restrictToIssues = opts.issueIdentifiers != null;
  const allowed = new Set(
    (opts.issueIdentifiers ?? [])
      .map((id) => {
        try {
          return parseGitHubIssueNumber(id);
        } catch {
          return null;
        }
      })
      .filter((n): n is number => n != null),
  );
  if (restrictToIssues && allowed.size === 0) return [];
  const pageSize = GITHUB_ISSUE_COMMENTS_PAGE_SIZE;
  const out: IssueActivityComment[] = [];
  for (let at = 1; at <= GITHUB_ISSUE_COMMENTS_MAX_PAGES; at++) {
    const parsed = await page(
      `repos/${opts.slug}/issues/comments?since=${encodeURIComponent(opts.since)}` +
        `&sort=created&direction=desc&per_page=${pageSize}&page=${at}`,
    );
    if (!parsed || parsed.length === 0) break;
    for (const item of parsed) {
      const comment = parseGitHubIssueCommentNode(item, restrictToIssues ? allowed : null);
      if (!comment) continue;
      out.push(comment);
      if (out.length >= limit) return out;
    }
    if (parsed.length < pageSize) break;
  }
  return out;
}
