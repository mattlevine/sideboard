/**
 * Drafts waiting on the person's answer (the autonomy dial), one JSON file per
 * kind, shared with the skill script that sends it:
 * - post: `~/.sideboard/x-post-drafts.json`, `.claude/skills/announce-on-x/post.mjs`
 * - image: `~/.sideboard/image-drafts.json`, `.claude/skills/pr-images/upload.mjs`
 * - merge: `~/.sideboard/merge-drafts.json`, the `merge_gate` tool (`merge-gate.ts`)
 *
 * The script (or the gate) writes the draft and refuses under `ask` until the
 * person's answer is recorded here. Only the person's send path records it
 * (`recordOutboundDraftAnswer`), never `Orchestrator.send`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { worktreeImagePath } from '../agents/tool-images.js';
import { canonicalizeRepoPath } from '../git/worktree.js';
import {
  outboundDraftAnswer,
  type MergeDraftFacts,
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

export type OutboundDraft = PostDraft | ImageDraft | MergeDraft;

type DraftOf<K extends OutboundDraftKind> = K extends 'post' ? PostDraft : K extends 'image' ? ImageDraft : MergeDraft;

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
};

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
  const root = worktreePath?.trim() ? canonicalizeRepoPath(worktreePath.trim()) : '';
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
