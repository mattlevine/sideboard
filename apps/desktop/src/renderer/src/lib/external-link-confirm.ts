/**
 * Links asked for by agent-written content (artifacts, MCP app cards). A frame's
 * script can ask with no click, and a click or key press inside it can be reused
 * or provoked, so none of that opens anything: the person sees the whole URL and
 * presses Open (`components/ExternalLinkDialog.tsx`).
 */
import { useSyncExternalStore } from 'react';

/** After Cancel, the same frame is ignored this long, so it cannot hold the app in the dialog. */
export const QUIET_AFTER_CANCEL_MS = 2000;

export interface ExternalLinkAsk {
  id: number;
  /** Exactly what the dialog shows and what Open opens. */
  url: string;
  /** Who is asking, for the dialog. */
  from: string;
}

type Pending = ExternalLinkAsk & { source: object; settle: (opened: boolean) => void };

let pending: Pending | null = null;
let lastId = 0;
const quietUntil = new WeakMap<object, number>();
const listeners = new Set<() => void>();

function emit(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePendingExternalLink(): ExternalLinkAsk | null {
  return useSyncExternalStore(subscribe, () => pending);
}

/** The normalised http, https or mailto URL, or null. */
export function externalLinkHref(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  try {
    const url = new URL(raw.trim());
    return ['http:', 'https:', 'mailto:'].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

/** `before + host + after` is `href`; `host` is what the dialog emphasises. */
export function externalLinkParts(href: string): { before: string; host: string; after: string } {
  const url = new URL(href);
  let before = url.protocol;
  let host = url.pathname;
  if (url.protocol !== 'mailto:') {
    const password = url.password ? `:${url.password}` : '';
    before += `//${url.username || password ? `${url.username}${password}@` : ''}`;
    host = url.host;
  }
  return { before, host, after: href.slice(before.length + host.length) };
}

const NAME_MAX = 60;

/** Who is asking, with a title that cannot take over the dialog. */
export function linkAsker(kind: 'artifact' | 'app card', name: string): string {
  const chars = Array.from(name.replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim());
  const short = chars.length > NAME_MAX ? `${chars.slice(0, NAME_MAX - 1).join('')}…` : chars.join('');
  return `The ${kind} “${short}”`;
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

/**
 * Ask the person to open `raw`. Resolves true once it has opened. While one link
 * is on screen, others are refused: the URL under the pointer never changes.
 */
export function requestExternalLink(raw: unknown, from: string, source: object): Promise<boolean> {
  const url = externalLinkHref(raw);
  if (!url || pending || Date.now() < (quietUntil.get(source) ?? 0)) return Promise.resolve(false);
  return new Promise((settle) => {
    pending = { id: ++lastId, url, from, source, settle };
    emit();
  });
}

export function answerExternalLink(id: number, open: boolean): void {
  const asked = pending;
  if (!asked || asked.id !== id) return;
  pending = null;
  emit();
  if (!open) {
    quietUntil.set(asked.source, Date.now() + QUIET_AFTER_CANCEL_MS);
    asked.settle(false);
    return;
  }
  void window.sideboard.openExternal(asked.url).then(
    () => asked.settle(true),
    () => asked.settle(false),
  );
}

/** A link request posted to the artifact pane. Only the pane's own iframes are heard. */
export function requestArtifactLink(source: unknown, url: unknown, pane: Element | null): void {
  const frame = Array.from(pane?.querySelectorAll('iframe') ?? []).find(
    (f) => f.contentWindow && f.contentWindow === source,
  );
  if (pane && frame) void requestExternalLink(url, linkAsker('artifact', frame.title), pane);
}
