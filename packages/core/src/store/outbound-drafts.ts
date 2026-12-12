/**
 * Drafts waiting on the person's answer (the autonomy dial), one JSON file per
 * kind, shared with the skill script that sends it:
 * - post: `~/.sideboard/x-post-drafts.json`, `.claude/skills/announce-on-x/post.mjs`
 * - image: `~/.sideboard/image-drafts.json`, `.claude/skills/pr-images/upload.mjs`
 * - merge: `~/.sideboard/merge-drafts.json`, the `merge_gate` tool (`merge-gate.ts`)
 * - comment: `~/.sideboard/comment-drafts.json`, `commentGate` below, called by
 *   `github_comment`, `linear_comment`, and `abletime_comment` (the `post` setting)
 *
 * The script (or the gate) writes the draft and refuses under `ask` until the
 * person's answer is recorded here. Only the person's send path records it
 * (`recordOutboundDraftAnswer`), never `Orchestrator.send`.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { worktreeImagePath } from '../agents/tool-images.js';
import { canonicalizeRepoPath } from '../git/worktree.js';
import { isPlanQuestionAnswersMessage, pickedAnswerLines } from '../plan/ask-user.js';
import {
  COMMENT_SERVICES,
  OUTBOUND_DRAFT_ASKS,
  outboundDraftAnswer,
  type CommentTarget,
  type MergeDraftFacts,
  type OutboundPolicy,
  type OutboundDraftKind,
  type OutboundDraftStatus,
  type OutboundDraftView,
  type PostDraftAskQuestion,
} from './outbound-autonomy.js';

interface DraftBase {
  id: string;
  pr: number;
  repo: string;
  /** Worktree the draft came from, so the Needs you row can load its images. */
  worktreePath?: string;
  status: OutboundDraftStatus;
  createdAt: string;
  answeredAt?: string;
}

export interface PostDraft extends DraftBase {
  text: string;
  /** Absolute path; post.mjs resolves it from the cwd. */
  image?: string;
  /** sha256 of the image bytes, so a swapped file is a different draft. */
  imageSha256?: string;
}

export interface ImageDraft extends DraftBase {
  /** The text shown with the images, and the ask's question. */
  caption: string;
  /** Absolute paths and the sha256 of each file's bytes, in upload order. */
  images: Array<{ path: string; sha256: string }>;
}

/** Its id hashes the repo, PR, and head, so a new push is a new draft (`merge-gate.ts`). */
export interface MergeDraft extends DraftBase, MergeDraftFacts {
  /** The ask's question: `mergeAskQuestion` in `merge-gate.ts`. */
  question: string;
}

/** A PR or issue comment. `pr` is the GitHub number (0 for a ticket); `repo` is `owner/repo` or ''. */
export interface CommentDraft extends DraftBase, CommentTarget {
  /** The exact body that posts, and the ask's question. */
  text: string;
}

export type OutboundDraft = PostDraft | ImageDraft | MergeDraft | CommentDraft;

type DraftOf<K extends OutboundDraftKind> = {
  post: PostDraft;
  image: ImageDraft;
  merge: MergeDraft;
  comment: CommentDraft;
}[K];

export interface OutboundDraftFile<K extends OutboundDraftKind = OutboundDraftKind> {
  drafts: Record<string, DraftOf<K>>;
}

/**
 * Per kind: its drafts file, the text its ask showed (the post, the image
 * caption, or the merge line), and every image it would send, in order.
 */
type DraftKind<D> = { file: string; question: (draft: D) => string; images: (draft: D) => string[] };

const DRAFT_KINDS: { [K in OutboundDraftKind]: DraftKind<DraftOf<K>> } = {
  post: { file: 'x-post-drafts.json', question: (d) => d.text ?? '', images: (d) => (d.image ? [d.image] : []) },
  image: { file: 'image-drafts.json', question: (d) => d.caption ?? '', images: (d) => (d.images ?? []).map((i) => i.path) },
  merge: { file: 'merge-drafts.json', question: (d) => d.question ?? '', images: () => [] },
  comment: { file: 'comment-drafts.json', question: (d) => d.text ?? '', images: () => [] },
};

/** A worktree path as drafts store it, or '' when there is none. */
const worktreeRoot = (path: string | null | undefined): string =>
  path?.trim() ? canonicalizeRepoPath(path.trim()) : '';

const draftKind = <K extends OutboundDraftKind>(kind: K) => DRAFT_KINDS[kind] as DraftKind<DraftOf<K>>;

export function outboundDraftsPath(kind: OutboundDraftKind, home = homedir()): string {
  return join(home, '.sideboard', DRAFT_KINDS[kind].file);
}

export function readOutboundDrafts<K extends OutboundDraftKind>(
  kind: K,
  path = outboundDraftsPath(kind),
): OutboundDraftFile<K> {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<OutboundDraftFile<K>>;
    if (parsed && typeof parsed.drafts === 'object' && parsed.drafts) {
      return { drafts: parsed.drafts as Record<string, DraftOf<K>> };
    }
  } catch {
    // missing or unreadable: no drafts
  }
  return { drafts: {} };
}

/** Write JSON readable only by this user, atomically (temp file, then rename). */
export function writePrivateJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

export function writeOutboundDrafts(file: OutboundDraftFile, path: string): void {
  writePrivateJson(path, file);
}

/**
 * The newest pending draft of this kind whose ask showed exactly this text,
 * drafted in this chat's worktree. Captions repeat across parallel chats, so
 * the text alone never picks a draft: no worktree, no match.
 */
export function findPendingOutboundDraft<K extends OutboundDraftKind>(
  kind: K,
  text: string,
  worktreePath: string | null | undefined,
  path = outboundDraftsPath(kind),
  file: OutboundDraftFile<K> = readOutboundDrafts(kind, path),
): DraftOf<K> | null {
  const want = text.trim();
  const root = worktreeRoot(worktreePath);
  if (!want || !root) return null;
  const { question } = draftKind(kind);
  let best: DraftOf<K> | null = null;
  for (const draft of Object.values(file.drafts)) {
    if (draft.status !== 'pending' || question(draft).trim() !== want) continue;
    if (!draft.worktreePath || canonicalizeRepoPath(draft.worktreePath) !== root) continue;
    if (!best || draft.createdAt > best.createdAt) best = draft;
  }
  return best;
}

/**
 * What a Needs you row shows for the pending draft behind an ask: its PR,
 * repo, and each image as a path in the chat's worktree (`outside` keeps the
 * absolute path and is never read; `missing` when the file is gone). Scoped
 * to that worktree, like `findPendingOutboundDraft`. Read-only.
 */
export function outboundDraftView(
  kind: OutboundDraftKind,
  text: string,
  worktreePath: string | null | undefined,
  path = outboundDraftsPath(kind),
): OutboundDraftView | null {
  const root = worktreePath?.trim() ?? '';
  const draft = findPendingOutboundDraft(kind, text, root, path);
  if (!draft) return null;
  const images = draftKind(kind).images(draft).map((file) => {
    const rel = root ? worktreeImagePath(file, root) : null;
    if (!rel) return { path: file, outside: true };
    return existsSync(join(root, rel)) ? { path: rel } : { path: rel, missing: true };
  });
  if (kind === 'comment') {
    const { service, target } = draft as CommentDraft;
    return { pr: draft.pr, repo: draft.repo, images, comment: { service, target } };
  }
  if (kind !== 'merge') return { pr: draft.pr, repo: draft.repo, images };
  const { title, base, additions, deletions, changedFiles, checks } = draft as MergeDraft;
  return {
    pr: draft.pr,
    repo: draft.repo,
    images,
    merge: { title, base, additions, deletions, changedFiles, checks: checks ?? null },
  };
}

/**
 * Record the person's answer (Post / Don't post, Upload / Don't upload) on the
 * pending draft whose text the ask showed, drafted in the answering chat's
 * worktree (`worktreePath`), so an answer in one chat never approves another
 * chat's draft with the same text. Returns the updated draft, or null
 * when the message was not an answer or no pending draft matches (then
 * nothing is approved and the script keeps waiting).
 *
 * `home` points the drafts files at another home directory (tests).
 */
export function recordOutboundDraftAnswer(
  questions: readonly PostDraftAskQuestion[] | undefined | null,
  message: string,
  worktreePath: string | null | undefined,
  opts: { home?: string; now?: Date } = {},
): OutboundDraft | null {
  const got = outboundDraftAnswer(questions, message);
  if (!got) return null;
  const path = outboundDraftsPath(got.kind, opts.home);
  const file = readOutboundDrafts(got.kind, path);
  const draft = findPendingOutboundDraft(got.kind, questions![0]!.question, worktreePath, path, file);
  if (!draft) return null;
  const next = { ...draft, status: got.answer, answeredAt: (opts.now ?? new Date()).toISOString() };
  file.drafts[draft.id] = next;
  writeOutboundDrafts(file, path);
  return next;
}

/**
 * Record from a person's send: the answer on a pending draft, or else the
 * comments the message could be typing (`recordTypedComments`). A broken
 * drafts file must not block the message.
 */
export function recordOutboundDraftAnswerQuietly(
  questions: readonly PostDraftAskQuestion[] | undefined | null,
  message: string,
  worktreePath: string | null | undefined,
): void {
  try {
    if (outboundDraftAnswer(questions, message)) recordOutboundDraftAnswer(questions, message, worktreePath);
    else recordTypedComments(message, worktreePath);
  } catch (err) {
    console.warn('[sideboard] could not record the answer on the draft', err);
  }
}

// ── Comments the person typed ──────────────────────────────────────────────

/** How long a typed comment stays an answer: this request, not a later one. */
const TYPED_COMMENT_MS = 60 * 60 * 1000;
/** Recent sends kept per file; older ones fall off. */
const TYPED_COMMENT_KEEP = 40;

type TypedComments = { sends: Array<{ worktreePath: string; hashes: string[]; expiresAt: string }> };

function typedCommentsPath(home = homedir()): string {
  return join(home, '.sideboard', 'typed-comments.json');
}

/** Whitespace-insensitive, so a reflowed paste is the same comment. */
function normalizeCommentText(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

const QUOTED = [/"([^"]+)"/g, /“([^”]+)”/g, /`([^`\n]+)`/g, /```[^\n]*\n([\s\S]*?)```/g];
/** Longer sends (a pasted log) are not typed comments; this bounds the work on every send. */
const TYPED_COMMENT_MAX_CHARS = 4000;
/** "comment on #12: Thanks: great" needs only the first colons. */
const TYPED_COMMENT_COLONS = 3;

/**
 * The comments a person's message could be typing, normalized: the whole
 * message, what follows one of its first colons ("comment on #12: Thanks,
 * fixed"), each quoted or fenced span, and a `>` blockquote. A comment tool
 * posts without asking only when its body is exactly one of these, so "ok" in
 * "ok merge it" is not a typed comment, and an agent's own wording always asks.
 */
export function typedCommentCandidates(message: string): string[] {
  const text = message.trim();
  if (!text || text.length > TYPED_COMMENT_MAX_CHARS) return [];
  const out = new Set<string>([text]);
  for (const m of [...text.matchAll(/:\s+/g)].slice(0, TYPED_COMMENT_COLONS)) {
    out.add(text.slice(m.index! + m[0].length));
  }
  for (const re of QUOTED) for (const m of text.matchAll(re)) out.add(m[1]!);
  const quote = text
    .split('\n')
    .filter((line) => /^\s*>/.test(line))
    .map((line) => line.replace(/^\s*>\s?/, ''));
  if (quote.length) out.add(quote.join('\n'));
  return [...out].map(normalizeCommentText).filter(Boolean);
}

/** Only hashes go to disk, never the person's words. */
const commentHash = (text: string) => createHash('sha256').update(normalizeCommentText(text)).digest('hex');

function readTypedComments(path: string): TypedComments {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<TypedComments>;
    return { sends: Array.isArray(parsed.sends) ? parsed.sends : [] };
  } catch {
    return { sends: [] };
  }
}

/**
 * Remember what a person's message could be typing as a comment, for this
 * worktree (`typedCommentCandidates`), so a comment tool that posts exactly
 * that text does not ask again: the person already wrote it. Call only from
 * the person's own send paths. Picked ask answers count by their picked
 * lines only.
 */
export function recordTypedComments(
  message: string,
  worktreePath: string | null | undefined,
  opts: { home?: string; now?: Date } = {},
): void {
  const root = worktreeRoot(worktreePath);
  if (!root || typeof message !== 'string') return;
  const said = isPlanQuestionAnswersMessage(message.trim()) ? pickedAnswerLines(message).join('\n') : message;
  const hashes = typedCommentCandidates(said).map(commentHash);
  if (!hashes.length) return;
  const now = opts.now ?? new Date();
  const path = typedCommentsPath(opts.home);
  const live = readTypedComments(path).sends.filter((s) => Date.parse(s.expiresAt) > now.getTime());
  const send = { worktreePath: root, hashes, expiresAt: new Date(now.getTime() + TYPED_COMMENT_MS).toISOString() };
  writePrivateJson(path, { sends: [...live, send].slice(-TYPED_COMMENT_KEEP) });
}

/** Whether the person typed exactly this comment in this worktree's chat, recently. */
export function personTypedComment(
  body: string,
  worktreePath: string | null | undefined,
  opts: { home?: string; now?: Date } = {},
): boolean {
  const root = worktreeRoot(worktreePath);
  if (!root || !normalizeCommentText(body)) return false;
  const want = commentHash(body);
  const now = (opts.now ?? new Date()).getTime();
  return readTypedComments(typedCommentsPath(opts.home)).sends.some(
    (s) => s.worktreePath === root && Date.parse(s.expiresAt) > now && s.hashes?.includes(want),
  );
}

// ── The comment gate ───────────────────────────────────────────────────────

type CommentAskUser = {
  questions: Array<{
    header: string;
    question: string;
    multiSelect: false;
    options: Array<{ label: string; description: string }>;
  }>;
};

export type CommentGateResult =
  | { action: 'send'; reason: string; draft?: string }
  | { action: 'refuse'; reason: string }
  | { action: 'ask'; reason: string; draft: string; askUser: CommentAskUser };

/** What the comment tools send: where, and the exact body (already trimmed the way the service posts it). */
export type CommentInput = CommentTarget & { body: string; pr?: number; repo?: string };

/** "owner/repo#12 on GitHub", "ENG-123 on Linear". */
function commentWhere(comment: CommentTarget): string {
  return `${comment.target} on ${COMMENT_SERVICES[comment.service]}`;
}

/** Same id for the same destination, text, and worktree, so a retry finds its answer. */
function commentDraftId(comment: CommentInput, root: string): string {
  return createHash('sha256')
    .update(`${comment.service}\n${comment.target}\n${root}\n${comment.body.trim()}`)
    .digest('hex')
    .slice(0, 16);
}

function commentAskPayload(comment: CommentInput): CommentAskUser {
  const ask = OUTBOUND_DRAFT_ASKS.comment;
  return {
    questions: [
      {
        header: ask.header,
        question: comment.body.trim(),
        multiSelect: false,
        options: [
          { label: ask.approve, description: `Posts this comment on ${commentWhere(comment)} as you.` },
          { label: ask.decline, description: 'Nothing is posted.' },
        ],
      },
    ],
  };
}

/**
 * Decide one PR or issue comment under the project's `post` setting, and under
 * ask write the pending draft the Needs you row reads.
 *
 * - allow: send. never: refuse with the reason.
 * - ask (default): send when the person tapped Post on this exact comment, or
 *   typed it in this chat (`personTypedComment`). Otherwise write a draft to
 *   `~/.sideboard/comment-drafts.json` and return the ask_user payload.
 *
 * A draft lives in a worktree (the Needs you row and the answer find it
 * there), so a chat without one cannot be asked and is refused under ask.
 * After a `send` with `draft`, call `markCommentPosted`.
 */
export function commentGate(input: {
  policy: OutboundPolicy;
  comment: CommentInput;
  worktreePath: string | null | undefined;
  home?: string;
  now?: Date;
}): CommentGateResult {
  const { policy, comment } = input;
  if (policy === 'allow') return { action: 'send', reason: 'Posting is set to Allow for this project.' };
  if (policy === 'never') {
    return {
      action: 'refuse',
      reason: 'Posting (PR and issue comments) is set to Never for this project. Do not post. Give the person the comment in chat.',
    };
  }
  const body = comment.body.trim();
  if (!body) return { action: 'refuse', reason: 'The comment is empty.' };
  const root = worktreeRoot(input.worktreePath);
  if (!root) {
    return {
      action: 'refuse',
      reason:
        'Posting is set to Ask first for this project, and only a worktree chat can ask. Do not post. Give the person the comment in chat.',
    };
  }
  const now = input.now ?? new Date();
  const path = outboundDraftsPath('comment', input.home);
  const file = readOutboundDrafts('comment', path);
  const id = commentDraftId(comment, root);
  const existing = file.drafts[id];
  if (existing?.status === 'approved') return { action: 'send', reason: 'The person tapped Post on this comment.', draft: id };
  if (existing?.status === 'declined') {
    return { action: 'refuse', reason: "The person tapped Don't post. Do not post this comment unless they ask again." };
  }
  if (existing?.status === 'posted') return { action: 'refuse', reason: 'This comment is already posted. Do not post it again.' };
  if (personTypedComment(body, root, { home: input.home, now })) {
    return { action: 'send', reason: 'The person typed this comment in this chat.' };
  }
  if (!existing) {
    file.drafts[id] = {
      id,
      service: comment.service,
      target: comment.target,
      pr: comment.pr ?? 0,
      repo: comment.repo ?? '',
      text: body,
      worktreePath: root,
      status: 'pending',
      createdAt: now.toISOString(),
    };
    writeOutboundDrafts(file, path);
  }
  return {
    action: 'ask',
    reason: 'Posting is set to Ask first for this project, and the person has not seen this comment.',
    draft: id,
    askUser: commentAskPayload(comment),
  };
}

/** Mark a sent comment draft posted, so a retry does not post it twice. */
export function markCommentPosted(id: string, home?: string): void {
  const path = outboundDraftsPath('comment', home);
  const file = readOutboundDrafts('comment', path);
  const draft = file.drafts[id];
  if (!draft) return;
  file.drafts[id] = { ...draft, status: 'posted' };
  writeOutboundDrafts(file, path);
}
