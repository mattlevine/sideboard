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
 * The secondary line under a Needs you row's title. A Post or Image draft is
 * named by its kind ("Post to X"), like the desktop row; its text is below.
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


/** A Post or Image draft on a Needs you row. Mirrors `PhoneListDraft` in packages/core/src/remote/phone-list-ask.ts. */
export type PhoneListDraft = {
  kind: 'post' | 'image';
  approve: string;
  decline: string;
  /** Absent when no pending draft in this chat's checkout has this text. */
  pr?: number;
  repo?: string;
  /** Worktree paths, fetched over `media`. */
  images: string[];
  /** Images the row cannot show (gone, or outside the checkout). */
  unseen?: number;
};

/**
 * What the row says under the draft. Same wording as the desktop row
 * (`NeedsYouDraft.tsx`), with "below" for the phone, where the images sit
 * under the text.
 */
export function draftDetail(draft: PhoneListDraft): string {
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
