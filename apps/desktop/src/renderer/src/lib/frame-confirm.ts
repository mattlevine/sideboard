/**
 * Links and chat messages asked for by agent-written content (artifacts, MCP app
 * cards). A frame's script can ask with no click, and a click inside it can be
 * reused or provoked, so none of that does anything alone: the person sees the
 * whole URL or message and accepts it (`components/FrameConfirmDialog.tsx`).
 */
import { useSyncExternalStore } from 'react';
import { createFrameConfirm, externalLinkHref, frameAsker, shownMessageText, type FrameAsk } from '@sideboard/mcp-ui';

const asks = createFrameConfirm();

export const answerFrameAsk = asks.answer;

export function usePendingFrameAsk(): FrameAsk | null {
  return useSyncExternalStore(asks.subscribe, asks.pending);
}

/** Ask the person to open `raw`. Resolves true once it has opened. */
export function requestExternalLink(raw: unknown, from: string, source: object): Promise<boolean> {
  const url = externalLinkHref(raw);
  if (!url) return Promise.resolve(false);
  return asks.ask({ kind: 'link', url }, from, source, () => window.sideboard.openExternal(url));
}

/** Ask the person to send `raw` to the chat. `send` gets exactly the text shown. */
export function requestChatMessage(
  raw: unknown,
  from: string,
  source: object,
  send: (text: string) => unknown,
): Promise<boolean> {
  const text = shownMessageText(raw);
  if (!text) return Promise.resolve(false);
  return asks.ask({ kind: 'message', text }, from, source, () => send(text));
}

/**
 * The person pressed Review on a card's context: show it, and `add` it only if
 * they accept. `text` is already `shownMessageText`.
 */
export function reviewCardContext(
  text: string,
  from: string,
  source: object,
  add: (text: string) => unknown,
): Promise<boolean> {
  return asks.ask({ kind: 'context', text }, from, source, () => add(text));
}

/**
 * Whether the person just clicked or typed in `frame`. A card need not say so
 * itself: its click activates the app's page too, and focus shows which frame it
 * was (a frame cannot take the focus unclicked, `main/frame-focus.ts`).
 */
export function cardWasClicked(event: Event, frame: Element): boolean {
  // Set by the browser when the sender asks for it; TypeScript's DOM types lack it.
  if ((event as { userActivation?: { isActive: boolean } | null }).userActivation?.isActive) return true;
  return navigator.userActivation?.isActive === true && document.activeElement === frame;
}

/** Printable ASCII only: anything else stays encoded, so it cannot pose as another letter. */
function decodeAscii(text: string): string {
  return text.replace(/%([2-7][0-9a-f])/gi, (escape, hex: string) => {
    const code = parseInt(hex, 16);
    return code < 0x7f ? String.fromCharCode(code) : escape;
  });
}

export type MailRecipients = Record<'to' | 'cc' | 'bcc', string[]>;

/** Everyone a `mailto:` URL writes to: its path and its to, cc and bcc fields. */
export function mailRecipients(href: string): MailRecipients {
  const found: MailRecipients = { to: [], cc: [], bcc: [] };
  const add = (field: keyof MailRecipients, value: string) =>
    found[field].push(...decodeAscii(value).split(/[,;]/).map((a) => a.trim()).filter(Boolean));
  const rest = href.slice('mailto:'.length);
  const query = rest.indexOf('?');
  add('to', query < 0 ? rest : rest.slice(0, query));
  // Past a `#` too: showing one recipient too many is better than hiding one.
  for (const pair of query < 0 ? [] : rest.slice(query + 1).split(/[&#]/)) {
    const equals = pair.indexOf('=');
    const field = decodeAscii(pair.slice(0, Math.max(equals, 0))).trim().toLowerCase();
    if (field === 'to' || field === 'cc' || field === 'bcc') add(field, pair.slice(equals + 1));
  }
  return found;
}

/** A link request posted to the artifact pane. Only the pane's own iframes are heard. */
export function requestArtifactLink(source: unknown, url: unknown, pane: Element | null): void {
  const frame = Array.from(pane?.querySelectorAll('iframe') ?? []).find(
    (f) => f.contentWindow && f.contentWindow === source,
  );
  if (pane && frame) void requestExternalLink(url, frameAsker('artifact', frame.title), pane);
}
