/**
 * Post drafts waiting on Post / Don't post. One JSON file shared with
 * `.claude/skills/announce-on-x/post.mjs`, which writes the draft and refuses
 * to post under `ask` until the person's answer is recorded here.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  postDraftAnswer,
  type PostDraftAskQuestion,
  type PostDraftStatus,
} from './outbound-autonomy.js';

export interface PostDraft {
  id: string;
  pr: number;
  repo: string;
  text: string;
  /** Path as the agent passed it (worktree-relative when it was). */
  image?: string;
  /** sha256 of the image bytes, so a swapped file is a different draft. */
  imageSha256?: string;
  /** Worktree the draft came from, so the Needs you row can load the image. */
  worktreePath?: string;
  status: PostDraftStatus;
  createdAt: string;
  answeredAt?: string;
}

export interface PostDraftFile {
  drafts: Record<string, PostDraft>;
}

export function postDraftsPath(home = homedir()): string {
  return join(home, '.sideboard', 'x-post-drafts.json');
}

/** Same draft id post.mjs computes: PR, exact text, and image bytes. */
export function postDraftId(pr: number | string, text: string, imageSha256?: string | null): string {
  return createHash('sha256')
    .update(`${String(pr)}\n${text.trim()}\n${imageSha256 ?? ''}`)
    .digest('hex')
    .slice(0, 16);
}

export function readPostDrafts(path = postDraftsPath()): PostDraftFile {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<PostDraftFile>;
    if (parsed && typeof parsed.drafts === 'object' && parsed.drafts) {
      return { drafts: parsed.drafts as Record<string, PostDraft> };
    }
  } catch {
    // missing or unreadable: no drafts
  }
  return { drafts: {} };
}

function writePostDrafts(file: PostDraftFile, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(file, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** The newest pending draft with exactly this text. */
export function findPendingPostDraft(text: string, path = postDraftsPath()): PostDraft | null {
  const want = text.trim();
  if (!want) return null;
  let best: PostDraft | null = null;
  for (const draft of Object.values(readPostDrafts(path).drafts)) {
    if (draft.status !== 'pending' || draft.text.trim() !== want) continue;
    if (!best || draft.createdAt > best.createdAt) best = draft;
  }
  return best;
}

/**
 * Record Post / Don't post on the pending draft whose text the ask showed.
 * Returns the updated draft, or null when the message was not an answer or no
 * pending draft matches (then nothing is approved and post.mjs keeps waiting).
 */
export function recordPostDraftAnswer(
  questions: readonly PostDraftAskQuestion[] | undefined | null,
  message: string,
  opts: { path?: string; now?: Date } = {},
): PostDraft | null {
  const answer = postDraftAnswer(questions, message);
  if (!answer) return null;
  const path = opts.path ?? postDraftsPath();
  const draft = findPendingPostDraft(questions![0]!.question, path);
  if (!draft) return null;
  const file = readPostDrafts(path);
  const next: PostDraft = {
    ...draft,
    status: answer,
    answeredAt: (opts.now ?? new Date()).toISOString(),
  };
  file.drafts[draft.id] = next;
  writePostDrafts(file, path);
  return next;
}

