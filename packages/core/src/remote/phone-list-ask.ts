import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { worktreeImagePath } from '../agents/tool-images.js';
import {
  OUTBOUND_DRAFT_ASKS,
  outboundDraftAskKind,
  type OutboundDraftKind,
  type PostDraftAskQuestion,
} from '../store/outbound-autonomy.js';
import { findPendingOutboundDraft, outboundDraftImages, outboundDraftsPath } from '../store/outbound-drafts.js';
import type { RemoteAskQuestion } from './protocol.js';

/**
 * A "Post to X" or "Upload image" ask on a phone Needs you row: the two
 * button labels, and the pending draft behind the ask (its PR, repo, and
 * images as worktree paths the phone fetches over E2E `media`). `pr` is
 * absent when no pending draft in this chat's worktree has this text, so
 * the row says the button cannot send yet.
 */
export interface PhoneListDraft {
  kind: OutboundDraftKind;
  approve: string;
  decline: string;
  pr?: number;
  repo?: string;
  /** `outside`: not under the chat's worktree, so never read. `missing`: no longer on this Mac. */
  images: Array<{ path: string; missing?: true; outside?: true }>;
}

/**
 * Same lookup as the desktop's `getOutboundDraft`: scoped to the chat's
 * worktree, since the same caption in another chat is another draft.
 * Null when the ask is not a draft ask. `home` points at a test home.
 */
export function phoneListDraft(
  questions: readonly PostDraftAskQuestion[] | null | undefined,
  worktreePath: string | null | undefined,
  home = homedir(),
): PhoneListDraft | null {
  const kind = outboundDraftAskKind(questions);
  if (!kind) return null;
  const { approve, decline } = OUTBOUND_DRAFT_ASKS[kind];
  const root = worktreePath?.trim() ?? '';
  let draft = null;
  try {
    draft = findPendingOutboundDraft(kind, questions![0]!.question, root, outboundDraftsPath(kind, home));
  } catch {
    // An unreadable drafts file is "no draft on file", never a broken list.
  }
  if (!draft) return { kind, approve, decline, images: [] };
  const images = outboundDraftImages(draft).map((file) => {
    const rel = root ? worktreeImagePath(file, root) : null;
    if (!rel) return { path: file.split('/').pop() || file, outside: true as const };
    return existsSync(join(root, rel)) ? { path: rel } : { path: rel, missing: true as const };
  });
  return { kind, approve, decline, pr: draft.pr, repo: draft.repo, images };
}

/** Options the open chat and the Needs you list both send as a prompt. */
export function phoneAskQuestions(
  questions: Array<{ question: string; options: Array<{ label: string; description?: string }> }>,
): RemoteAskQuestion[] {
  return questions.map((question) => ({
    question: question.question,
    options: question.options.map(({ label, description }) => (description ? { label, description } : { label })),
  }));
}

export interface PhoneListAskQuestion extends RemoteAskQuestion {
  header?: string;
}

export interface PhoneListAsk {
  questions: PhoneListAskQuestion[];
  /** Set when the ask is a Post or Image draft; the row shows the draft instead of a plain choice list. */
  draft?: PhoneListDraft;
}

/** The ask a Needs you row answers in place, with its draft when it is one. */
export function phoneListAsk(
  questions: PostDraftAskQuestion[],
  worktreePath: string | null | undefined,
  home?: string,
): PhoneListAsk {
  const draft = phoneListDraft(questions, worktreePath, home);
  return {
    questions: phoneAskQuestions(questions).map((question, index) => ({
      ...question,
      ...(questions[index]?.header?.trim() ? { header: questions[index]!.header!.trim() } : {}),
    })),
    ...(draft ? { draft } : {}),
  };
}
