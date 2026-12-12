import { homedir } from 'node:os';
import {
  OUTBOUND_DRAFT_ASKS,
  outboundDraftAskKind,
  type OutboundDraftKind,
  type OutboundDraftView,
  type PostDraftAskQuestion,
} from '../store/outbound-autonomy.js';
import { outboundDraftsPath, outboundDraftView } from '../store/outbound-drafts.js';
import type { RemoteAskQuestion } from './protocol.js';

/**
 * A "Post to X" or "Upload image" ask on a phone Needs you row: the two
 * button labels, and the pending draft behind the ask. `pr` is absent when
 * no pending draft in this chat's worktree has this text, so the row says
 * the button cannot send yet.
 */
export interface PhoneListDraft {
  kind: OutboundDraftKind;
  approve: string;
  decline: string;
  pr?: number;
  repo?: string;
  /** Worktree paths the phone fetches over E2E `media`. */
  images: string[];
  /** Images the row cannot show: gone from this Mac, or outside the checkout (never sent). */
  unseen?: number;
}

/**
 * The desktop row's lookup (`outboundDraftView`), cut to what the phone shows.
 * Null when the ask is not a draft ask. `home` points at a test home.
 */
export function phoneListDraft(
  questions: readonly PostDraftAskQuestion[] | null | undefined,
  worktreePath: string | null | undefined,
  home = homedir(),
): PhoneListDraft | null {
  const kind = outboundDraftAskKind(questions);
  // The phone has no merge row yet: a merge ask shows as a plain choice, and the answer still records.
  if (!kind || kind === 'merge') return null;
  const { approve, decline } = OUTBOUND_DRAFT_ASKS[kind];
  let view: OutboundDraftView | null = null;
  try {
    view = outboundDraftView(kind, questions![0]!.question, worktreePath, outboundDraftsPath(kind, home));
  } catch {
    // A malformed draft entry is "no draft on file" for this row, never a broken phone list.
  }
  if (!view) return { kind, approve, decline, images: [] };
  const images = view.images.filter((image) => !image.missing && !image.outside).map((image) => image.path);
  const unseen = view.images.length - images.length;
  return { kind, approve, decline, pr: view.pr, repo: view.repo, images, ...(unseen ? { unseen } : {}) };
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
