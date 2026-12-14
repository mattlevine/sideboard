import { pickedAnswerLines } from '../plan/ask-user.js';

/**
 * The autonomy dial: per kind of action that leaves this Mac, ask, allow, or
 * never. Set for all projects (`defaults.outbound` in app settings) and per
 * project on its profile (Settings → Projects); see `resolveOutboundPolicy`.
 *
 * - `announce`: public posts under the product's name, today the X ship note
 *   (`.claude/skills/announce-on-x/post.mjs`). Any future public channel uses it.
 * - `comment`: PR, issue, and ticket comments from the `github_comment`,
 *   `linear_comment`, and `abletime_comment` tools (`commentGate` in
 *   `outbound-drafts.ts`), review comments included.
 * - `image`: images on a pull request (`.claude/skills/pr-images/upload.mjs`).
 * - `merge`: the worktree `merge_gate` tool (`merge-gate.ts`).
 * The skill scripts read the same settings file and draft files. See
 * `docs/system/safety.md`, "The autonomy dial".
 *
 * Pure: the renderer imports this through `@sideboard/outbound-autonomy`.
 * Draft file IO is in `outbound-drafts.ts`.
 */

export const OUTBOUND_KINDS = ['merge', 'announce', 'comment', 'deploy', 'image'] as const;
export type OutboundKind = (typeof OUTBOUND_KINDS)[number];

/**
 * `post` was one setting for X posts and comments. It split into `announce`
 * and `comment`. Reading: a scope that stores neither new kind reads its
 * `post` as both, so nothing becomes more permissive (`storedOutboundPolicy`).
 * Writing: the settings file still carries `post`, the strictest of the two
 * at each scope (`withLegacyPostPolicies`), because worktrees on an older
 * checkout run the old `post.mjs` against the same file. Stop writing it per
 * `docs/system/safety.md` ("The autonomy dial"). `scripts/outbound-gate.mjs`
 * (`outboundPolicyFrom`) mirrors the read.
 */
const LEGACY_POST_KINDS: readonly OutboundKind[] = ['announce', 'comment'];

const OUTBOUND_POLICIES = ['ask', 'allow', 'never'] as const;
export type OutboundPolicy = (typeof OUTBOUND_POLICIES)[number];

/** Nothing leaves the machine without an answer unless the person allowed that kind. */
export const DEFAULT_OUTBOUND_POLICY: OutboundPolicy = 'ask';

export type OutboundPolicies = Partial<Record<OutboundKind, OutboundPolicy>>;

export function normalizeOutboundPolicy(value: unknown): OutboundPolicy | null {
  return typeof value === 'string' && (OUTBOUND_POLICIES as readonly string[]).includes(value)
    ? (value as OutboundPolicy)
    : null;
}

/** One kind's stored policy, reading a legacy `post` for `announce` and `comment`. */
function storedOutboundPolicy(outbound: unknown, kind: OutboundKind): OutboundPolicy | null {
  if (!outbound || typeof outbound !== 'object' || Array.isArray(outbound)) return null;
  const raw = outbound as Record<string, unknown>;
  const own = normalizeOutboundPolicy(raw[kind]);
  if (own || !LEGACY_POST_KINDS.includes(kind)) return own;
  // `post` beside a split kind is the written-back copy, not the person's choice for this kind.
  if (LEGACY_POST_KINDS.some((k) => normalizeOutboundPolicy(raw[k]))) return null;
  return normalizeOutboundPolicy(raw.post);
}

/**
 * Keep only known kinds with a known policy (a legacy `post` becomes
 * `announce` and `comment`). A project stores Ask too, so it can stay Ask
 * under a parent's or all projects' Allow. Pass `dropAsk` for the
 * all-projects defaults, where Ask is the fallback and is not written.
 */
export function normalizeOutboundPolicies(
  raw: unknown,
  { dropAsk = false }: { dropAsk?: boolean } = {},
): OutboundPolicies | undefined {
  const out: OutboundPolicies = {};
  for (const kind of OUTBOUND_KINDS) {
    const policy = storedOutboundPolicy(raw, kind);
    if (policy && !(dropAsk && policy === DEFAULT_OUTBOUND_POLICY)) out[kind] = policy;
  }
  return Object.keys(out).length ? out : undefined;
}

/** A dial edit: a policy sets that kind, `null` clears it (it follows the next level again). */
export type OutboundPoliciesPatch = Partial<Record<OutboundKind, OutboundPolicy | null>>;

export function patchOutboundPolicies(
  current: OutboundPolicies | undefined,
  patch: OutboundPoliciesPatch,
  options?: { dropAsk?: boolean },
): OutboundPolicies | undefined {
  // Normalize first, so a legacy `post` is already split and a cleared kind stays cleared.
  const next: Record<string, unknown> = { ...normalizeOutboundPolicies(current) };
  // Unknown kinds fall out in normalizeOutboundPolicies.
  for (const [kind, value] of Object.entries(patch)) {
    if (value == null) delete next[kind];
    else if (normalizeOutboundPolicy(value)) next[kind] = value;
  }
  return normalizeOutboundPolicies(next, options);
}

/** The strictest of several settings (never, then ask, then allow); ask when there are none. */
export function strictestOutboundPolicy(policies: readonly OutboundPolicy[]): OutboundPolicy {
  if (policies.includes('never')) return 'never';
  if (!policies.length || policies.includes('ask')) return 'ask';
  return 'allow';
}

/**
 * The projects and all-projects defaults as the settings file stores them:
 * each scope that sets `announce` or `comment` also gets `post`, the strictest
 * of the two, so a checkout from before the split (whose `post.mjs` reads
 * `post`) is never looser than the new setting. A project's unset kind counts
 * as what it falls to (all projects, else Ask); all projects writes `post`
 * only when it is not Ask, like every other kind there.
 */
export function withLegacyPostPolicies<P extends { outbound?: OutboundPolicies }>(
  projects: Record<string, P>,
  defaults: OutboundPolicies | undefined,
): { projects: Record<string, P>; defaults: OutboundPolicies | undefined } {
  const legacyPost = (own: OutboundPolicies | undefined, below: OutboundPolicies | undefined) =>
    strictestOutboundPolicy(LEGACY_POST_KINDS.map((k) => own?.[k] ?? below?.[k] ?? DEFAULT_OUTBOUND_POLICY));
  const sets = (outbound: OutboundPolicies | undefined) => LEGACY_POST_KINDS.some((k) => outbound?.[k]);
  const withPost = (outbound: OutboundPolicies, post: OutboundPolicy) => ({ ...outbound, post }) as OutboundPolicies;
  const out: Record<string, P> = {};
  for (const [key, profile] of Object.entries(projects)) {
    out[key] = sets(profile.outbound)
      ? { ...profile, outbound: withPost(profile.outbound!, legacyPost(profile.outbound, defaults)) }
      : profile;
  }
  const globalPost = legacyPost(defaults, undefined);
  return {
    projects: out,
    defaults: globalPost === DEFAULT_OUTBOUND_POLICY ? defaults : withPost(defaults!, globalPost),
  };
}

/** The key project profiles are stored under: the repo path without a trailing slash. */
export function profileRepoKey(path: string | null | undefined): string {
  return (path ?? '').trim().replace(/\/+$/, '');
}

/**
 * The stored project keys that govern a repo path, nearest first: its own and
 * every stored ancestor (a worktree or a nested repo). A stored path below the
 * repo never matches, or `/Users/me` would take the first project's settings.
 */
export function matchingProfileKeys(projects: Record<string, unknown> | undefined, repoPath: string | null | undefined): string[] {
  const want = profileRepoKey(repoPath);
  if (!want || !projects) return [];
  return Object.keys(projects)
    .map((key) => ({ key, stored: profileRepoKey(key) }))
    .filter(({ stored }) => stored && (stored === want || want.startsWith(`${stored}/`)))
    .sort((a, b) => b.stored.length - a.stored.length)
    .map(({ key }) => key);
}

/**
 * Where one kind's policy comes from: a stored project (`key`, this repo's own
 * profile or, when it has none, the nearest parent's), all projects, or the
 * default (Ask).
 */
export type ResolvedOutboundPolicy = {
  policy: OutboundPolicy;
  source: 'project' | 'all' | 'default';
  /** The project profile key that set it, when `source` is `project`. */
  key: string | null;
};

/**
 * The dial as every gate enforces it, for one kind: the governing profile's
 * choice (this repo's own profile, or the nearest parent's when this repo has
 * none: `matchingProfileKeys`), else the all-projects default, else Ask.
 *
 * A repo with a profile of its own never takes an unset kind from its parent:
 * before the all-projects default existed, such a kind asked, and it still
 * falls to all projects (Ask unless the person changes it there), so nothing
 * becomes more permissive without the person choosing it.
 * `scripts/outbound-gate.mjs` (`outboundPolicyFrom`) mirrors this rule.
 */
export function resolveOutboundPolicy(
  projects: Record<string, { outbound?: OutboundPolicies }> | undefined,
  defaults: OutboundPolicies | undefined,
  repoPath: string | null | undefined,
  kind: OutboundKind,
): ResolvedOutboundPolicy {
  const [key] = matchingProfileKeys(projects, repoPath);
  const policy = key ? storedOutboundPolicy(projects?.[key]?.outbound, kind) : null;
  if (key && policy) return { policy, source: 'project', key };
  const global = storedOutboundPolicy(defaults, kind);
  if (global) return { policy: global, source: 'all', key: null };
  return { policy: DEFAULT_OUTBOUND_POLICY, source: 'default', key: null };
}

// ── Drafts waiting on the person ───────────────────────────────────────────

/**
 * The ask_user wording that marks a draft for each enforced kind. The skill
 * scripts print the same payloads: `announce-on-x/post.mjs` (post) and
 * `pr-images/upload.mjs` (image); the `merge_gate` tool prints merge's, and the
 * comment tools print comment's. The question is the exact text (the post,
 * the image caption, the merge line, or the comment), so the answer can find
 * its draft. `label` is the Needs you row's kind.
 *
 * A draft kind names what goes out, not its dial setting: `post` (a post to X)
 * is governed by `announce`, `comment` by `comment`. `post` stays the draft
 * kind because the phone protocol carries it.
 */
export const OUTBOUND_DRAFT_ASKS = {
  post: { label: 'Post', header: 'Post to X', approve: 'Post', decline: "Don't post" },
  image: { label: 'Image', header: 'Upload image', approve: 'Upload', decline: "Don't upload" },
  merge: { label: 'Merge', header: 'Merge PR', approve: 'Merge', decline: "Don't merge" },
  comment: { label: 'Comment', header: 'Post comment', approve: 'Post', decline: "Don't post" },
} as const;

export type OutboundDraftKind = keyof typeof OUTBOUND_DRAFT_ASKS;

/** CI on a pull request's head when the merge was drafted. */
export type MergeChecks = { passed: number; failed: number; pending: number };

/** What a merge row shows besides the PR: its title, base, diff stat, and checks. */
export type MergeDraftFacts = {
  title: string;
  base: string;
  additions: number;
  deletions: number;
  changedFiles: number;
  /** Null when the forge reports no checks to Sideboard. */
  checks: MergeChecks | null;
};

/** Where a comment draft goes. */
export const COMMENT_SERVICES = { github: 'GitHub', linear: 'Linear', abletime: 'AbleTime' } as const;
export type CommentService = keyof typeof COMMENT_SERVICES;

/** A comment's destination: the service, and `owner/repo#12` or a ticket (`ENG-123`). */
export type CommentTarget = { service: CommentService; target: string };

/** "owner/repo#12 on GitHub", "ENG-123 on Linear". */
export function commentWhere(comment: CommentTarget): string {
  return `${comment.target} on ${COMMENT_SERVICES[comment.service]}`;
}

/**
 * The Post option's description on a comment ask. It names the draft id, so
 * the answer binds to the draft the person saw (`outboundDraftLookup`).
 */
export function commentPostDescription(where: string, id: string): string {
  return `Posts this comment on ${where} as you (draft ${id}).`;
}

/**
 * What a Needs you row shows for a pending draft: the PR, the repo, and each
 * image as a worktree path (`outside` when it is not under the draft's
 * worktree, so it is not read; `missing` when the file is gone). A merge
 * draft has no images and carries `merge`; a comment draft carries `comment`
 * (`pr` is the GitHub issue or PR number, 0 for a ticket).
 */
export type OutboundDraftView = {
  pr: number;
  repo: string;
  images: Array<{ path: string; missing?: boolean; outside?: boolean }>;
  merge?: MergeDraftFacts;
  comment?: CommentTarget;
};

/** `posted` and `uploaded` are written by the skill scripts once the draft went out. */
export type OutboundDraftStatus =
  | 'pending'
  | 'approved'
  | 'declined'
  /** A comment claimed by the one call sending it (`commentGate`). */
  | 'sending'
  | 'posted'
  | 'uploaded'
  | 'skipped';

export type PostDraftAskQuestion = {
  question: string;
  header?: string;
  multiSelect?: boolean;
  options: Array<{ label: string; description?: string }>;
};

/** Typographic apostrophes count: "Don’t post" is "Don't post". */
const plainLabel = (label: string) => label.trim().replace(/’/g, "'");

/** Which kind's draft this ask_user set is (one question, that header, both buttons), or null. */
export function outboundDraftAskKind(
  questions: readonly PostDraftAskQuestion[] | undefined | null,
): OutboundDraftKind | null {
  if (!questions || questions.length !== 1) return null;
  const q = questions[0]!;
  if (q.multiSelect) return null;
  const header = (q.header ?? '').trim();
  const labels = q.options.map((o) => plainLabel(o.label));
  for (const kind of Object.keys(OUTBOUND_DRAFT_ASKS) as OutboundDraftKind[]) {
    const ask = OUTBOUND_DRAFT_ASKS[kind];
    if (header === ask.header && labels.includes(ask.approve) && labels.includes(ask.decline)) return kind;
  }
  return null;
}

/**
 * Read the person's answer to a draft ask from the message they sent.
 * The Needs you row, the chat picker, and the phone all send the formatted
 * answer, whose last line is `   → Post`. The draft text sits above it and can
 * hold its own arrows ("Settings → Projects"), so only the last line that
 * starts with an arrow is the answer. A typed reply that is exactly the label
 * counts too. Anything else is not an answer to the draft.
 */
export function outboundDraftAnswer(
  questions: readonly PostDraftAskQuestion[] | undefined | null,
  message: string,
): { kind: OutboundDraftKind; answer: 'approved' | 'declined' } | null {
  const kind = outboundDraftAskKind(questions);
  if (!kind) return null;
  const ask = OUTBOUND_DRAFT_ASKS[kind];
  const text = message.trim();
  const arrow = pickedAnswerLines(text).at(-1);
  const picked = plainLabel((arrow ?? text).replace(/[.!]+$/, ''));
  if (picked === ask.approve) return { kind, answer: 'approved' };
  if (picked === ask.decline) return { kind, answer: 'declined' };
  return null;
}

/**
 * The key that finds an ask's draft (`findPendingOutboundDraft`): a comment's
 * draft id from its Post option, or for the other kinds the ask's exact text.
 * '' when a comment ask names no draft, so nothing matches.
 */
export function outboundDraftLookup(
  kind: OutboundDraftKind,
  questions: readonly PostDraftAskQuestion[] | undefined | null,
): string {
  const ask = questions?.[0];
  if (kind !== 'comment') return ask?.question ?? '';
  const post = ask?.options.find((o) => plainLabel(o.label) === OUTBOUND_DRAFT_ASKS.comment.approve);
  return /\(draft ([0-9a-f]{16})\)\.$/.exec(post?.description ?? '')?.[1] ?? '';
}
