import { artifactSvgPage, injectArtifactTheme } from '../../packages/core/src/util/artifact-theme';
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
  doneWhen?: { at: string };
}): boolean {
  if (chat.permission?.id) return true;
  if (chat.plan?.text) return true;
  if (chat.doneWhen) return true;
  if (chat.decision && (chat.decision.text || chat.decision.fields?.length)) return true;
  return Boolean(chat.ask?.questions.some((question) => question.options.length > 0));
}

/**
 * The row answers a plain ask in place (no permission or plan ahead of it), so
 * the question renders under the row as markdown and the row skips its reason
 * line, which repeats the question as raw text.
 */
export function rowShowsAsk(chat: {
  permission?: { id?: string } | null;
  plan?: { text?: string };
  ask?: { questions: Array<{ options: unknown[] }> };
}): boolean {
  if (chat.permission?.id || chat.plan?.text) return false;
  return Boolean(chat.ask?.questions.some((question) => question.options.length > 0));
}

/**
 * A chat as its workspace lists it: a reason that only repeats the workspace's
 * pull request label ("CI failing" under a CI failing label) is dropped there.
 * Needs you lists the chat on its own and keeps the reason.
 */
export function chatUnderWorktreeLabel<T extends { blockedReason?: string }>(chat: T, badge?: { label?: string }): T {
  const reason = chat.blockedReason?.trim().toLowerCase();
  if (!reason || reason !== badge?.label?.trim().toLowerCase()) return chat;
  return { ...chat, blockedReason: undefined };
}

/** The secondary line under a Needs you row's title. */
export function needsYouRowReason(chat: { title: string; blockedReason?: string }): string {
  return rowReason(chat.blockedReason, chat.title);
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
 * The WebView document for an HTML or SVG artifact (or an `.svg` file). The
 * phone app is dark only, so the page gets Sideboard's dark theme: `data-theme`,
 * `color-scheme`, and a base layer the page's own CSS overrides (core
 * `artifact-theme.ts`). A bare SVG not drawn for the theme keeps a white page.
 */
export function phoneDocumentHtml(kind: 'html' | 'svg', content: string): string {
  const page = kind === 'html' || /<html[\s>]/i.test(content) ? withPhoneViewport(content) : artifactSvgPage(content);
  return injectArtifactTheme(page, 'dark');
}
