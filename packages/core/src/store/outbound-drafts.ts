/**
 * Drafts waiting on the person's answer (the autonomy dial), one JSON file per
 * kind, shared with the skill script that sends it:
 * - post (the `announce` setting): `~/.sideboard/x-post-drafts.json`, `.claude/skills/announce-on-x/post.mjs`
 * - image: `~/.sideboard/image-drafts.json`, `.claude/skills/pr-images/upload.mjs`
 * - merge: `~/.sideboard/merge-drafts.json`, the `merge_gate` tool (`merge-gate.ts`)
 * - comment: `~/.sideboard/comment-drafts.json`, `commentGate` below, called by
 *   `github_comment`, `linear_comment`, and `abletime_comment` (the `comment` setting);
 *   `~/.sideboard/comment-sends/<id>` is the claim on one approved send
 *
 * The script (or the gate) writes the draft and refuses under `ask` until the
 * person's answer is recorded here. Only the person's send path records it
 * (`recordOutboundDraftAnswer`), never `Orchestrator.send`.
 */
import { createHash } from 'node:crypto';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { worktreeImagePath } from '../agents/tool-images.js';
import { canonicalizeRepoPath } from '../git/worktree.js';
import {
  OUTBOUND_DRAFT_ASKS,
  commentPostDescription,
  commentWhere,
  outboundDraftAnswer,
  outboundDraftLookup,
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
 * The pending draft behind an ask, in this chat's worktree. `key` is what
 * `outboundDraftLookup` reads from the ask: a comment's draft id (the ask
 * names it, so the same text to two destinations never picks the wrong one),
 * or for the other kinds the ask's exact text, newest first. Captions repeat
 * across parallel chats, so no worktree, no match.
 */
export function findPendingOutboundDraft<K extends OutboundDraftKind>(
  kind: K,
  key: string,
  worktreePath: string | null | undefined,
  path = outboundDraftsPath(kind),
  file: OutboundDraftFile<K> = readOutboundDrafts(kind, path),
): DraftOf<K> | null {
  const want = key.trim();
  const root = worktreeRoot(worktreePath);
  if (!want || !root) return null;
  const pendingHere = (draft: DraftOf<K>) =>
    draft.status === 'pending' && Boolean(draft.worktreePath) && canonicalizeRepoPath(draft.worktreePath!) === root;
  if (kind === 'comment') {
    const draft = Object.hasOwn(file.drafts, want) ? file.drafts[want]! : null;
    return draft && pendingHere(draft) ? draft : null;
  }
  const { question } = draftKind(kind);
  let best: DraftOf<K> | null = null;
  for (const draft of Object.values(file.drafts)) {
    if (!pendingHere(draft) || question(draft).trim() !== want) continue;
    if (!best || draft.createdAt > best.createdAt) best = draft;
  }
  return best;
}

/**
 * What a Needs you row shows for the pending draft behind an ask (`key` as in
 * `findPendingOutboundDraft`): its PR, repo, and each image as a path in the
 * chat's worktree (`outside` keeps the absolute path and is never read;
 * `missing` when the file is gone). Read-only.
 */
export function outboundDraftView(
  kind: OutboundDraftKind,
  key: string,
  worktreePath: string | null | undefined,
  path = outboundDraftsPath(kind),
): OutboundDraftView | null {
  const root = worktreePath?.trim() ?? '';
  const draft = findPendingOutboundDraft(kind, key, root, path);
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

/** Whether a comment ask still shows this draft: its exact text, and its target and id on Post. */
function commentAskShows(draft: CommentDraft, ask: PostDraftAskQuestion): boolean {
  const post = ask.options.find((o) => o.label.trim() === OUTBOUND_DRAFT_ASKS.comment.approve);
  return ask.question.trim() === draft.text && post?.description === commentPostDescription(commentWhere(draft), draft.id);
}

/**
 * Record the person's answer (Post / Don't post, Upload / Don't upload) on the
 * pending draft behind the ask, drafted in the answering chat's worktree
 * (`worktreePath`), so an answer in one chat never approves another chat's
 * draft. A comment answer binds to the draft id its ask named, and only while
 * the ask still shows that draft's text and target. Returns the updated
 * draft, or null when the message was not an answer or no pending draft
 * matches (then nothing is approved and the script keeps waiting).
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
  const draft = findPendingOutboundDraft(got.kind, outboundDraftLookup(got.kind, questions), worktreePath, path, file);
  if (!draft) return null;
  if (got.kind === 'comment' && !commentAskShows(draft as CommentDraft, questions![0]!)) return null;
  const next = { ...draft, status: got.answer, answeredAt: (opts.now ?? new Date()).toISOString() };
  file.drafts[draft.id] = next;
  writeOutboundDrafts(file, path);
  return next;
}

/** Record from a person's send. A broken drafts file must not block the message. */
export function recordOutboundDraftAnswerQuietly(
  questions: readonly PostDraftAskQuestion[] | undefined | null,
  message: string,
  worktreePath: string | null | undefined,
): void {
  try {
    recordOutboundDraftAnswer(questions, message, worktreePath);
  } catch (err) {
    console.warn('[sideboard] could not record the answer on the draft', err);
  }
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

/** Same id for the same destination, text, and worktree, so a retry finds its answer. */
function commentDraftId(comment: CommentInput, root: string): string {
  return createHash('sha256')
    .update(`${comment.service}\n${comment.target}\n${root}\n${comment.body.trim()}`)
    .digest('hex')
    .slice(0, 16);
}

function commentAskPayload(comment: CommentInput, id: string): CommentAskUser {
  const ask = OUTBOUND_DRAFT_ASKS.comment;
  return {
    questions: [
      {
        header: ask.header,
        question: comment.body.trim(),
        multiSelect: false,
        options: [
          { label: ask.approve, description: commentPostDescription(commentWhere(comment), id) },
          { label: ask.decline, description: 'Nothing is posted.' },
        ],
      },
    ],
  };
}

/** One send at a time per approved draft: an exclusive file, created before the network call. */
const commentClaimPath = (id: string, home = homedir()) => join(home, '.sideboard', 'comment-sends', id);

function setCommentStatus(id: string, status: OutboundDraftStatus, home?: string): void {
  const path = outboundDraftsPath('comment', home);
  const file = readOutboundDrafts('comment', path);
  const draft = file.drafts[id];
  if (!draft) return;
  file.drafts[id] = { ...draft, status };
  writeOutboundDrafts(file, path);
}

/** Claim an approved draft for this send (approved → sending). False when another call holds it. */
function claimCommentSend(id: string, home?: string): boolean {
  const claim = commentClaimPath(id, home);
  mkdirSync(dirname(claim), { recursive: true });
  try {
    closeSync(openSync(claim, 'wx', 0o600));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw err;
  }
  setCommentStatus(id, 'sending', home);
  return true;
}

/** After a claimed send: posted, or back to approved so one retry can send it. Releases the claim. */
export function finishCommentSend(id: string, sent: boolean, home?: string): void {
  setCommentStatus(id, sent ? 'posted' : 'approved', home);
  rmSync(commentClaimPath(id, home), { force: true });
}

/**
 * Decide one PR, issue, or ticket comment under the `comment` setting, and under ask
 * write the pending draft the Needs you row reads.
 *
 * - allow: send. never: refuse with the reason.
 * - ask (default): send only when the person tapped Post on this exact draft
 *   (same destination, text, and worktree), and only from the one call that
 *   claims it. Otherwise write a draft to `~/.sideboard/comment-drafts.json`
 *   and return the ask_user payload, which names the draft id.
 *
 * A draft lives in a worktree (the Needs you row and the answer find it
 * there), so a chat without one is refused under ask. After a `send` with
 * `draft`, call `finishCommentSend`.
 */
export function commentGate(input: {
  policy: OutboundPolicy;
  comment: CommentInput;
  worktreePath: string | null | undefined;
  home?: string;
  now?: Date;
}): CommentGateResult {
  const { policy, comment } = input;
  if (policy === 'allow') return { action: 'send', reason: 'Comments are set to Allow for this project.' };
  if (policy === 'never') {
    return {
      action: 'refuse',
      reason: 'Comments (PR, issue, and ticket) are set to Never for this project. Do not post. Give the person the comment in chat.',
    };
  }
  const body = comment.body.trim();
  if (!body) return { action: 'refuse', reason: 'The comment is empty.' };
  const root = worktreeRoot(input.worktreePath);
  if (!root) {
    return {
      action: 'refuse',
      reason: `Comments are set to Ask first for this project, and this chat has no worktree to hold a draft. Do not post. Show the person the exact comment and where it goes (${commentWhere(comment)}) in chat, and ask them to post it.`,
    };
  }
  const path = outboundDraftsPath('comment', input.home);
  const file = readOutboundDrafts('comment', path);
  const id = commentDraftId(comment, root);
  const existing = file.drafts[id];
  switch (existing?.status) {
    case 'approved':
      return claimCommentSend(id, input.home)
        ? { action: 'send', reason: 'The person tapped Post on this comment.', draft: id }
        : { action: 'refuse', reason: 'Another call is sending this comment. Do not send it again.' };
    case 'sending':
      return { action: 'refuse', reason: 'Another call is sending this comment. Do not send it again.' };
    case 'declined':
      return { action: 'refuse', reason: "The person tapped Don't post. Do not post this comment unless they ask again." };
    case 'posted':
      return { action: 'refuse', reason: 'This comment is already posted. Do not post it again.' };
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
      createdAt: (input.now ?? new Date()).toISOString(),
    };
    writeOutboundDrafts(file, path);
  }
  return {
    action: 'ask',
    reason: 'Comments are set to Ask first for this project, and the person has not seen this comment.',
    draft: id,
    askUser: commentAskPayload(comment, id),
  };
}
