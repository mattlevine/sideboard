import { isBriefBoilerplateTitle } from '../threads/title.js';
import { REVIEW_TAB_TITLE } from '../review/review-write-gate.js';
import { soccerTokenFromTakenSlug, teamNameFromSlug, teamSlugFromName } from './teams.js';

/** Canonical worktree path for grouping tabs (browser-safe, no node:path). */
export function normalizeWorktreePath(worktreePath: string): string {
  const trimmed = (worktreePath ?? '').replace(/\/+$/, '') || '/';
  const absolute = trimmed.startsWith('/');
  const parts = trimmed.split('/').filter((p) => p && p !== '.');
  const out: string[] = [];
  for (const p of parts) {
    if (p === '..') {
      out.pop();
      continue;
    }
    out.push(p);
  }
  return (absolute ? '/' : '') + out.join('/');
}

export function worktreeNameFromPath(worktreePath: string): string {
  const normalized = worktreePath.replace(/\/+$/, '');
  const parts = normalized.split('/');
  return parts[parts.length - 1] || worktreePath;
}

/** Short sidebar labels. Enough to group a task, not a sentence. */
export const WORKSPACE_TAG_LIMIT = 8;
export const WORKSPACE_TAG_MAX_LENGTH = 32;

/**
 * Normalize workspace tags. A string splits on commas so "phone-sync, auth"
 * is two tags. Case-insensitive duplicates collapse. Empty input is [].
 */
export function normalizeWorkspaceTags(raw: unknown): string[] {
  const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(',') : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    if (typeof item !== 'string') continue;
    const tag = item.trim().replace(/\s+/g, ' ').slice(0, WORKSPACE_TAG_MAX_LENGTH);
    if (!tag) continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
    if (out.length >= WORKSPACE_TAG_LIMIT) break;
  }
  return out;
}

/** Union of tags on the chats that share one workspace, in first-seen order. */
export function workspaceTagsFromGroup(
  threads: Array<{ tags?: string[] | null }>,
): string[] {
  return normalizeWorkspaceTags(threads.flatMap((thread) => thread.tags ?? []));
}

/**
 * Distinct tags across workspaces, in first-seen order.
 * The per-workspace cap does not apply: the sidebar filter lists every tag in use.
 */
export function workspaceTagChoices(
  threads: readonly { tags?: readonly string[] | null }[],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const thread of threads) {
    for (const raw of thread.tags ?? []) {
      const [tag] = normalizeWorkspaceTags([raw]);
      if (!tag) continue;
      const key = tag.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(tag);
    }
  }
  return out;
}

/** Add a tag to the sidebar filter, or drop it when it is already selected. */
export function toggleWorkspaceTagFilter(selected: readonly string[], tag: string): string[] {
  const key = tag.toLowerCase();
  if (selected.some((item) => item.toLowerCase() === key)) {
    return selected.filter((item) => item.toLowerCase() !== key);
  }
  return [...selected, tag];
}

/**
 * A workspace stays visible when it has every selected tag.
 * An empty selection matches everything. Comparison is case-insensitive.
 */
export function workspaceMatchesTagFilter(
  tags: readonly string[],
  selected: readonly string[],
): boolean {
  if (selected.length === 0) return true;
  const have = new Set(tags.map((tag) => tag.toLowerCase()));
  return selected.every((tag) => have.has(tag.toLowerCase()));
}

/**
 * Ticket id safe for `<ticket>-<team>` (Linear `ENG-12` → `eng-12`,
 * GitHub `#44` → `44`).
 */
export function ticketSlugForBranch(sourceRef: string): string | null {
  const raw = sourceRef.trim();
  if (!raw) return null;
  const linear = raw.match(/\b([A-Za-z]{2,8}-\d{1,6})\b/);
  if (linear) return linear[1].toLowerCase();
  const hashed = raw.match(/^#(\d{1,8})$/);
  if (hashed) return hashed[1];
  const digits = raw.match(/^(\d{1,8})$/);
  if (digits) return digits[1];
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || null;
}

/** Worktree dir + placeholder branch slug when creating from a ticket. */
export function worktreeSlugForTicket(ticketRef: string, teamSlug: string): string {
  const ticket = ticketSlugForBranch(ticketRef);
  const team = teamSlug.trim().replace(/^thread\//, '');
  if (!ticket) return team;
  if (!team) return ticket;
  return `${ticket}-${team}`;
}

/**
 * True while the branch is still the Sideboard/Conductor-style placeholder
 * (soccer-team slug, leftover `thread/<team>`, or equal to the worktree dir).
 */
export function isPlaceholderBranch(branchName: string, worktreePath: string): boolean {
  const branch = branchName.trim();
  if (!branch || branch === 'HEAD') return true;
  if (branch.startsWith('thread/')) return true;
  const dir = worktreeNameFromPath(worktreePath).toLowerCase();
  const lower = branch.toLowerCase();
  if (lower === dir) return true;
  // `git worktree add -b` collisions keep the folder (`ajax`) and suffix the
  // branch (`ajax-2`). Those are still placeholders until first-turn rename.
  return Boolean(dir) && lower.startsWith(`${dir}-`) && /-\d+$/.test(lower);
}

/** Branch shown in the UI — team nickname while placeholder, else the real branch. */
export function branchDisplayLabel(branchName: string, worktreePath: string): string {
  const dir = worktreeNameFromPath(worktreePath);
  if (isPlaceholderBranch(branchName, worktreePath)) {
    const slug = branchName.replace(/^thread\//, '') || dir;
    return teamNameFromSlug(slug);
  }
  return branchName.trim();
}

/**
 * Chat title that names the task. Soccer-club nicknames are placeholders, not
 * a description of the work. A Review tab is an agent on the checkout, not
 * the checkout's name.
 */
export function taskPurposeTitle(title: string | null | undefined): string | null {
  const trimmed = title?.trim() ?? '';
  if (!trimmed || teamSlugFromName(trimmed) || trimmed === REVIEW_TAB_TITLE) return null;
  if (isBriefBoilerplateTitle(trimmed)) return null;
  return trimmed;
}

/** Fields that name where a workspace came from (a ticket or a PR). */
type SourceFields = {
  sourceType?: string | null;
  sourceRef?: string | null;
  prUrl?: string | null;
  prTitle?: string | null;
  title?: string | null;
  userSetTitle?: boolean;
};

/**
 * The name a workspace keeps for its source, so the key stays in view after a
 * branch rename: `#12 WIP login` for a PR workspace, and the `ENG-12 Fix the
 * login redirect` title a ticket workspace got at create. Null for any other
 * workspace, or before the PR title is known.
 */
export function sourceIdentityTitle(thread: SourceFields): string | null {
  if (thread.sourceType === 'pr') {
    const pr = thread.prTitle?.trim();
    const num =
      /^#?(\d+)$/.exec(thread.sourceRef?.trim() ?? '')?.[1] ??
      /\/pulls?\/(\d+)/.exec(thread.prUrl ?? '')?.[1];
    if (!pr) return null;
    return num && !new RegExp(`^#?${num}\\b`).test(pr) ? `#${num} ${pr}` : pr;
  }
  if (thread.sourceType === 'ticket' && thread.userSetTitle) {
    const titled = thread.title?.trim();
    return titled && titled !== REVIEW_TAB_TITLE ? titled : null;
  }
  return null;
}

/**
 * Conductor-style sidebar label:
 * user override → source (`#12` PR title, ticket key and title) → PR title →
 * purpose (while the branch is still a placeholder) → renamed branch →
 * soccer-team nickname.
 *
 * The purpose title is stamped from the first prompt, so the workspace is
 * named for the task before the agent renames the git branch.
 */
export function threadDisplayLabel(thread: {
  branchName: string;
  worktreePath: string;
  title?: string | null;
  prTitle?: string | null;
  userSetTitle?: boolean;
} & SourceFields): string {
  const titled = thread.title?.trim() ?? '';
  // request_review stamps userSetTitle so the agent row stays "Review".
  // That is not a rename of the checkout — keep the PR, branch, or nickname.
  if (thread.userSetTitle && titled && titled !== REVIEW_TAB_TITLE) return titled;
  const source = sourceIdentityTitle(thread);
  if (source) return source;
  if (thread.prTitle?.trim()) return thread.prTitle.trim();
  if (isPlaceholderBranch(thread.branchName, thread.worktreePath)) {
    const purpose = taskPurposeTitle(thread.title);
    if (purpose) return purpose;
  }
  return branchDisplayLabel(thread.branchName, thread.worktreePath);
}

/** @deprecated Prefer threadDisplayLabel — kept for call sites that only have branch/path. */
export function worktreeDisplayLabel(thread: {
  branchName: string;
  worktreePath: string;
  title?: string | null;
  prTitle?: string | null;
  userSetTitle?: boolean;
}): string {
  return threadDisplayLabel(thread);
}

/** Stable worktree row label for a group of chat tabs. */
export function worktreeDisplayLabelForGroup(
  threads: {
    branchName: string;
    worktreePath: string;
    createdAt: string;
    title?: string | null;
    prTitle?: string | null;
    userSetTitle?: boolean;
  }[],
): string {
  if (threads.length === 0) return 'Worktree';
  const canonical = [...threads].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]!;
  return threadDisplayLabel(canonical);
}

export type WorktreeAnchorLabel = {
  title: string;
  subtitle: string | null;
};

/**
 * Parent identity for nested sidebar chats: PR title, else a human branch.
 * Placeholder soccer-team (or leftover `thread/<team>`) refs become the
 * nickname — never the raw git name, which reads as a duplicate of the first chat.
 */
export function worktreeAnchorLabel(
  threads: {
    branchName: string;
    worktreePath: string;
    createdAt: string;
    prTitle?: string | null;
    title?: string | null;
  }[] &
    SourceFields[],
): WorktreeAnchorLabel {
  if (threads.length === 0) return { title: 'Worktree', subtitle: null };
  const canonical = [...threads].sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]!;
  const pr = threads.map((t) => t.prTitle?.trim()).find((v) => Boolean(v)) ?? '';
  const branch = (canonical.branchName ?? '').trim();
  const placeholder = isPlaceholderBranch(branch, canonical.worktreePath);
  const display = branchDisplayLabel(canonical.branchName, canonical.worktreePath);
  const realBranch =
    !placeholder && branch && branch !== 'HEAD' ? branch : null;
  // A ticket or PR workspace keeps its source in the name, renamed branch or not.
  const source = sourceIdentityTitle(canonical);
  if (source) {
    return { title: source, subtitle: realBranch && realBranch !== source ? realBranch : null };
  }
  if (pr) {
    return {
      title: pr,
      subtitle: realBranch && realBranch !== pr ? realBranch : null,
    };
  }
  // Name the checkout for the task as soon as the first prompt (or an explicit
  // create title) replaces the soccer nickname — don't wait for `git branch -m`.
  if (placeholder) {
    const purpose = taskPurposeTitle(canonical.title);
    if (purpose) return { title: purpose, subtitle: null };
  }
  if (display) {
    return {
      title: display,
      subtitle: realBranch && realBranch !== display ? realBranch : null,
    };
  }
  return {
    title: worktreeNameFromPath(canonical.worktreePath),
    subtitle: realBranch,
  };
}

/** Soccer nickname from the worktree folder, or null when the dir is not a club. */
export function agentNicknameFromWorktreePath(worktreePath: string): string | null {
  const dir = worktreeNameFromPath(worktreePath);
  if (!soccerTokenFromTakenSlug(dir)) return null;
  return teamNameFromSlug(dir);
}

/**
 * Short workspace name for History. A club folder shows its nickname; any other
 * checkout shows the folder. Orchestration and a checkout that is the repo
 * itself have no separate name.
 */
export function workspaceNameLabel(thread: {
  worktreePath?: string | null;
  repoPath?: string | null;
  sourceType?: string | null;
}): string | null {
  if (thread.sourceType === 'orchestration' || thread.repoPath === '__global__') return null;
  const path = thread.worktreePath?.trim() ?? '';
  if (!path) return null;
  const dir = worktreeNameFromPath(path);
  if (!dir || dir === '/' || dir === '.') return null;
  const repo = thread.repoPath?.trim() ?? '';
  if (repo && worktreeNameFromPath(repo).toLowerCase() === dir.toLowerCase()) return null;
  return agentNicknameFromWorktreePath(path) ?? dir;
}

/**
 * Text the left-sidebar project filter matches for one checkout.
 * Includes the row title (PR, task, or branch) and the workspace nickname,
 * which stays searchable after the row shows a PR or a renamed branch.
 */
export function workspaceSearchText(
  threads: {
    branchName: string;
    worktreePath: string;
    createdAt: string;
    title?: string | null;
    prTitle?: string | null;
    repoPath?: string | null;
    sourceType?: string | null;
  }[],
): string {
  if (threads.length === 0) return '';
  const anchor = worktreeAnchorLabel(threads);
  const named = workspaceNameLabel(threads[0]!);
  return [anchor.title, anchor.subtitle, named].filter((part) => part?.trim()).join(' ');
}

/** Row title plus the checkout nickname when the row shows a PR or renamed branch. */
export function workspaceRowLabel(
  threads: {
    branchName: string;
    worktreePath: string;
    createdAt: string;
    title?: string | null;
    prTitle?: string | null;
    repoPath?: string | null;
    sourceType?: string | null;
  }[],
): { label: string; workspace?: string } {
  if (threads.length === 0) return { label: 'Worktree' };
  const label = worktreeAnchorLabel(threads).title;
  const named = workspaceNameLabel(threads[0]!);
  return named && named !== label ? { label, workspace: named } : { label };
}

/** PR / real git branch / parent row — never the nested agent’s own name. */
export function worktreeIdentityTitles(
  thread: {
    branchName?: string | null;
    worktreePath?: string | null;
    prTitle?: string | null;
  },
  parentTitle?: string | null,
): string[] {
  const out: string[] = [];
  const push = (value?: string | null) => {
    const trimmed = value?.trim();
    if (trimmed) out.push(trimmed);
  };
  push(parentTitle);
  push(thread.prTitle);
  const branch = thread.branchName?.trim() ?? '';
  const path = thread.worktreePath?.trim() ?? '';
  if (branch && path && branch !== 'HEAD' && !isPlaceholderBranch(branch, path)) {
    push(branch);
  }
  return out;
}

function foldLabel(value: string): string {
  return value
    .trim()
    .replace(/[.…]+$/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** True when `title` is the worktree/PR/branch (including a truncated copy). */
export function isWorktreeIdentityTitle(
  title: string,
  identities: readonly string[],
): boolean {
  const a = foldLabel(title);
  if (!a || a === 'untitled' || a === 'new agent') return true;
  for (const identity of identities) {
    const b = foldLabel(identity);
    if (!b) continue;
    if (a === b) return true;
    const shorter = a.length <= b.length ? a : b;
    const longer = a.length <= b.length ? b : a;
    if (shorter.length >= 20 && longer.startsWith(shorter)) return true;
  }
  return false;
}
