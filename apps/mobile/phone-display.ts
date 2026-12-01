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

