/**
 * Drafts waiting on the person's answer (the autonomy dial), one JSON file per
 * kind, shared with the skill script that sends it:
 * - post: `~/.sideboard/x-post-drafts.json`, `.claude/skills/announce-on-x/post.mjs`
 * - image: `~/.sideboard/image-drafts.json`, `.claude/skills/pr-images/upload.mjs`
 *
 * The script writes the draft and refuses to send under `ask` until the
 * person's answer is recorded here. Only the person's send path records it
 * (`recordOutboundDraftAnswer`), never `Orchestrator.send`.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  outboundDraftAnswer,
  type OutboundDraftKind,
  type OutboundDraftStatus,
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

type DraftOf<K extends OutboundDraftKind> = K extends 'post' ? PostDraft : ImageDraft;

export interface OutboundDraftFile<K extends OutboundDraftKind = OutboundDraftKind> {
  drafts: Record<string, DraftOf<K>>;
}

const DRAFT_FILES: Record<OutboundDraftKind, string> = {
  post: 'x-post-drafts.json',
  image: 'image-drafts.json',
};

export function outboundDraftsPath(kind: OutboundDraftKind, home = homedir()): string {
  return join(home, '.sideboard', DRAFT_FILES[kind]);
}

/** The text the ask showed for this draft: the post, or the image caption. */
function draftQuestion(draft: PostDraft | ImageDraft): string {
  return ('text' in draft ? draft.text : draft.caption) ?? '';
}

/** Every image a draft would send, in order. A post has at most one. */
export function outboundDraftImages(draft: PostDraft | ImageDraft): string[] {
  if ('images' in draft) return draft.images.map((i) => i.path);
  return draft.image ? [draft.image] : [];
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

function writeOutboundDrafts(file: OutboundDraftFile, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** The newest pending draft of this kind whose ask showed exactly this text. */
export function findPendingOutboundDraft<K extends OutboundDraftKind>(
  kind: K,
  text: string,
  path = outboundDraftsPath(kind),
  file: OutboundDraftFile<K> = readOutboundDrafts(kind, path),
): DraftOf<K> | null {
  const want = text.trim();
  if (!want) return null;
  let best: DraftOf<K> | null = null;
  for (const draft of Object.values(file.drafts)) {
    if (draft.status !== 'pending' || draftQuestion(draft).trim() !== want) continue;
    if (!best || draft.createdAt > best.createdAt) best = draft;
  }
  return best;
}

/**
 * Record the person's answer (Post / Don't post, Upload / Don't upload) on the
 * pending draft whose text the ask showed. Returns the updated draft, or null
 * when the message was not an answer or no pending draft matches (then
 * nothing is approved and the script keeps waiting).
 *
 * `home` points the drafts files at another home directory (tests).
 */
export function recordOutboundDraftAnswer(
  questions: readonly PostDraftAskQuestion[] | undefined | null,
  message: string,
  opts: { home?: string; now?: Date } = {},
): PostDraft | ImageDraft | null {
  const got = outboundDraftAnswer(questions, message);
  if (!got) return null;
  const path = outboundDraftsPath(got.kind, opts.home);
  const file = readOutboundDrafts(got.kind, path);
  const draft = findPendingOutboundDraft(got.kind, questions![0]!.question, path, file);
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
): void {
  try {
    recordOutboundDraftAnswer(questions, message);
  } catch (err) {
    console.warn('[sideboard] could not record the answer on the draft', err);
  }
}
