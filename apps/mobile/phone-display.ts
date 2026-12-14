import type { PhoneRightHeader } from './phone-right-header';

/** Display rules for the phone list, chat header, and document viewer. Plain TS so core tests can import it. */

/**
 * The blocked reason without the chat title it often repeats
 * ("Waiting for plan approval: <title>" under a row titled <title>).
 */
export function rowReason(reason: string | undefined, title: string): string {
  const text = reason?.trim() ?? '';
  const name = title.trim();
  if (!text || !name) return text;
  for (const sep of [': ', ' — ', ' - ']) {
    if (text.toLowerCase().endsWith(`${sep}${name}`.toLowerCase())) return text.slice(0, -(sep.length + name.length)).trim();
  }
  return text;
}

/** A Needs you row the list can answer without opening the chat. */
export function canAnswerInline(chat: {
  permission?: { id?: string } | null;
  plan?: { text?: string };
  decision?: { text?: string; fields?: unknown[] };
  ask?: { questions: Array<{ options: unknown[] }> };
}): boolean {
  if (chat.permission?.id) return true;
  if (chat.plan?.text) return true;
  if (chat.decision && (chat.decision.text || chat.decision.fields?.length)) return true;
  return Boolean(chat.ask?.questions.some((question) => question.options.length > 0));
}

/**
 * The row answers a plain ask in place (no permission, plan, or draft ahead of
 * it), so the question renders under the row as markdown and the row skips its
 * reason line, which repeats the question as raw text.
 */
export function rowShowsAsk(chat: {
  permission?: { id?: string } | null;
  plan?: { text?: string };
  ask?: { questions: Array<{ options: unknown[] }>; draft?: unknown };
}): boolean {
  if (chat.permission?.id || chat.plan?.text || chat.ask?.draft) return false;
  return Boolean(chat.ask?.questions.some((question) => question.options.length > 0));
}

/**
 * The secondary line under a Needs you row's title. A Post, Image, or Comment
 * draft is named by its kind ("Post to X", "Post comment"), like the desktop
 * row; its text is below.
 */
export function needsYouRowReason(chat: {
  title: string;
  blockedReason?: string;
  ask?: { questions: Array<{ header?: string }>; draft?: unknown };
}): string {
  const header = chat.ask?.draft ? chat.ask.questions[0]?.header?.trim() : '';
  return header || rowReason(chat.blockedReason, chat.title);
}

/**
 * Something to land: a pull request, or changes on the branch. A fresh
 * workspace has neither, and its chat should not open on a Create PR bar.
 */
export function headerHasWork(header: PhoneRightHeader): boolean {
  return Boolean(
    header.prNumber ||
      header.prStatus ||
      header.prUrl ||
      header.dirty ||
      header.unpushed > 0 ||
      header.additions > 0 ||
      header.deletions > 0,
  );
}

const PHONE_VIEWPORT = '<meta name="viewport" content="width=device-width, initial-scale=1">';

/**
 * Desktop documents are written for a side column. Without a viewport tag the
 * WebView lays them out at 980px and shrinks the text, so add one.
 */
export function withPhoneViewport(html: string): string {
  if (/<meta[^>]+name=["']?viewport/i.test(html)) return html;
  if (/<head(?:\s[^>]*)?>/i.test(html)) return html.replace(/<head(?:\s[^>]*)?>/i, (head) => `${head}${PHONE_VIEWPORT}`);
  if (/<html(?:\s[^>]*)?>/i.test(html)) return html.replace(/<html(?:\s[^>]*)?>/i, (tag) => `${tag}<head>${PHONE_VIEWPORT}</head>`);
  return `${PHONE_VIEWPORT}${html}`;
}


/**
 * Where a comment goes, by service. Mirrors `COMMENT_SERVICES` in
 * packages/core/src/store/outbound-autonomy.ts (`phone-display.test.ts` checks).
 */
export const COMMENT_SERVICES = { github: 'GitHub', linear: 'Linear', abletime: 'AbleTime' } as const;
type CommentService = keyof typeof COMMENT_SERVICES;
const SERVICE_BY_NAME = new Map(Object.entries(COMMENT_SERVICES).map(([key, name]) => [name as string, key as CommentService]));
const OLDER_MAC_POST = new RegExp(
  `^Posts this comment on (.+) on (${[...SERVICE_BY_NAME.keys()].join('|')}) as you \\(draft [0-9a-f]{16}\\)\\.$`,
);

/** A Post, Image, or Comment draft on a Needs you row. Mirrors `PhoneListDraft` in packages/core/src/remote/phone-list-ask.ts. */
export type PhoneListDraft = {
  kind: 'post' | 'image' | 'comment';
  approve: string;
  decline: string;
  /** Absent when no pending draft in this chat's checkout matches the ask. */
  pr?: number;
  repo?: string;
  /** Worktree paths, fetched over `media`. */
  images: string[];
  /** Images the row cannot show (gone, or outside the checkout). */
  unseen?: number;
  /** A comment draft's destination: set when its draft is on file. */
  comment?: { service: CommentService; target: string };
  /** The draft id a comment ask names. Absent from an older Mac, which never sends `comment`. */
  draftId?: string;
};

/**
 * The draft a row shows. An older Mac looked comment drafts up by text, found
 * none, and sent no destination, though its answer still approves the draft
 * the ask names. For that Mac only, read the destination from the ask's Post
 * option ("Posts this comment on o/r#12 on GitHub as you (draft …)."). The
 * row cannot tell whether that draft is still waiting, so `draftDetail` says
 * it may already be answered.
 */
export function rowDraft(
  draft: PhoneListDraft,
  question: { options: Array<{ label: string; description?: string }> } | undefined,
): PhoneListDraft {
  if (draft.kind !== 'comment' || draft.comment || draft.draftId) return draft;
  const post = question?.options.find((option) => option.label.trim() === draft.approve);
  // The wording of `commentPostDescription` in packages/core/src/store/outbound-autonomy.ts, fixed for Macs already out.
  const where = OLDER_MAC_POST.exec(post?.description ?? '');
  const service = where && SERVICE_BY_NAME.get(where[2]!);
  if (!service) return draft;
  return { ...draft, comment: { service, target: where[1]! } };
}

/**
 * What the row says under the draft: the facts the desktop row
 * (`NeedsYouDraft.tsx`) gives, with "below" for the phone, where the images
 * sit under the text.
 */
export function draftDetail(draft: PhoneListDraft): string {
  if (draft.kind === 'comment') {
    if (!draft.comment) {
      return `No draft on file for this comment, so ${draft.approve} cannot send it yet. Open the chat to ask for a new draft.`;
    }
    const service = COMMENT_SERVICES[draft.comment.service];
    // No id: an older Mac, whose destination `rowDraft` read from the ask, so the draft may be gone.
    if (!draft.draftId) {
      return `Comment on ${draft.comment.target} — may already be answered. Nothing reaches ${service} until you tap ${draft.approve}.`;
    }
    return `Comment on ${draft.comment.target}, posted as you. Nothing reaches ${service} until you tap ${draft.approve}.`;
  }
  if (draft.pr == null) {
    return draft.kind === 'post'
      ? `No draft on file for this text, so ${draft.approve} cannot reach X yet. Open the chat to ask for a new draft.`
      : `No draft on file for this caption, so ${draft.approve} cannot reach GitHub yet. Open the chat to ask for a new draft.`;
  }
  const n = draft.images.length + (draft.unseen ?? 0);
  if (draft.kind === 'post') {
    const image = n ? ' with the image below' : '';
    return `Ship note for PR #${draft.pr}${image}. Nothing reaches X until you tap ${draft.approve}.`;
  }
  const what = n === 1 ? 'This image' : `These ${n} images`;
  return `${what} and caption, as a comment on PR #${draft.pr} in ${draft.repo ?? 'this repo'}. Nothing reaches GitHub until you tap ${draft.approve}.`;
}

/** Images the row cannot show. The person should see them in the chat before answering. */
export function draftUnseenNote(draft: PhoneListDraft): string {
  const unseen = draft.unseen ?? 0;
  if (unseen <= 0) return '';
  const what = unseen === 1 ? 'An image' : `${unseen} images`;
  return `${what} can’t be shown here (no longer on this Mac, or outside the checkout). Open the chat before you answer.`;
}
