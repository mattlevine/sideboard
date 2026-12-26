import { messagePartParentId } from '../../agents/message-parts.js';
import type { MessagePart, ThreadMessage, ThreadStatus } from '../../types/thread.js';
import { shownParts } from '../cloud-docs.js';

/**
 * One page of a cloud chat (docs/system/self-hosted-cloud.md §18.7): the
 * newest messages that fit, in the shape the Mac stores them. `from` is where
 * the page starts; ask `before: from` for the one older than it.
 */

export const TRANSCRIPT_PAGE_BYTES = 180 * 1024;
/**
 * What one turn's documents, and its notes, may each add up to, so a page
 * carries them whole. Apart, so a large document never blocks a note. A cloud
 * tool refuses past either (show-tools.ts).
 */
export const DOC_BYTES = TRANSCRIPT_PAGE_BYTES - 32 * 1024;
export const NOTE_BYTES = 12 * 1024;
/**
 * The final reply is whole up to this. It takes its room before tool output
 * does; a page full of documents and notes still has 8 KB of it.
 */
export const REPLY_BYTES = 32 * 1024;

export type TranscriptPage = { messages: ThreadMessage[]; more: boolean; from: number; status: ThreadStatus; lastError: string | null };

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Every string cut to `max` characters, at any depth. */
function clipStrings(value: unknown, max: number): unknown {
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max)}\n[…clipped…]` : value;
  if (Array.isArray(value)) return value.map((v) => clipStrings(v, max));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clipStrings(v, max)]));
  return value;
}

/** `value` with its strings cut as little as brings it within `room` bytes. */
function cutTo<T>(value: T, room: number): T {
  let best = clipStrings(value, 64) as T;
  for (let low = 65, high = room; low <= high; ) {
    const max = Math.floor((low + high) / 2);
    const next = clipStrings(value, max) as T;
    if (bytes(next) <= room) {
      best = next;
      low = max + 1;
    } else high = max - 1;
  }
  return best;
}

/**
 * Documents and notes past their share of a page (a mirrored chat's: a cloud
 * tool refuses first) are cut, the oldest first. `shown` are the calls of
 * `live` as they now stand.
 */
function withinShares(parts: MessagePart[], live: Map<MessagePart, 'doc' | 'note'>): { parts: MessagePart[]; shown: Set<MessagePart> } {
  const out = [...parts];
  for (const [kind, share] of [['doc', DOC_BYTES], ['note', NOTE_BYTES]] as const) {
    let total = parts.reduce((sum, p) => sum + (live.get(p) === kind ? bytes(p) : 0), 0);
    for (const [i, part] of parts.entries()) {
      if (total <= share) break;
      if (live.get(part) !== kind) continue;
      const size = bytes(part);
      out[i] = cutTo(part, Math.max(1024, share - (total - size)));
      total += bytes(out[i]) - size;
    }
  }
  return { parts: out, shown: new Set(out.filter((_, i) => live.has(parts[i]!))) };
}

type TextPart = Extract<MessagePart, { type: 'text' }>;

/** The final reply: the last run of the agent's own text, not a subagent's. */
function finalReply(parts: MessagePart[]): TextPart[] {
  const own = (p: MessagePart | undefined): p is TextPart => p?.type === 'text' && !messagePartParentId(p);
  let end = parts.length - 1;
  while (end >= 0 && !(own(parts[end]) && (parts[end] as TextPart).text.trim())) end--;
  if (end < 0) return [];
  let start = end;
  while (own(parts[start - 1])) start--;
  return parts.slice(start, end + 1) as TextPart[];
}

/**
 * A single message over the page size is cut to fit, so a page is never larger
 * than a frame carries. What the person was shown and the final reply go last:
 * replaced revisions, tool results, other inputs and earlier text go first.
 */
function fit(message: ThreadMessage): ThreadMessage {
  if (bytes(message) <= TRANSCRIPT_PAGE_BYTES) return message;
  const { parts: all, text = '', ...rest } = message;
  const { live, superseded } = shownParts(all ?? []);
  const shares = all && withinShares(all.filter((p) => !superseded.has(p)), live);
  let parts = shares?.parts;

  const run = parts ? finalReply(parts) : [];
  const joined = run.map((p) => p.text).join('');
  const reply = cutTo(run.length ? joined : text, REPLY_BYTES);
  // `text` is all the turn's text joined, so the reply is at its end: what gives way is what came before.
  const ofReply = run.length && text.trim() !== joined.trim() ? `[…clipped…]\n${reply}` : reply;
  const said = bytes(text) > REPLY_BYTES ? ofReply : text;
  let ending: MessagePart[] = run;
  if (run.length && reply !== joined) {
    ending = [{ ...run[0]!, text: reply }];
    const at = parts!.indexOf(run[0]!);
    parts = [...parts!.slice(0, at), ...ending, ...parts!.slice(at + run.length)];
  }
  const keep = new Set<MessagePart>([...(shares?.shown ?? []), ...ending]);

  const cut = (max: number): ThreadMessage => ({
    ...(clipStrings(rest, max) as typeof rest),
    text: said,
    ...(parts ? { parts: parts.map((p) => (keep.has(p) ? p : (clipStrings(p, max) as MessagePart))) } : {}),
  });
  let out: ThreadMessage = { ...rest, text: said, ...(parts ? { parts } : {}) };
  for (let max = 16_000; bytes(out) > TRANSCRIPT_PAGE_BYTES && max >= 64; max = Math.floor(max / 2)) out = cut(max);
  // Too many parts even so: drop the oldest that are neither, keeping the newest of them.
  while (bytes(out) > TRANSCRIPT_PAGE_BYTES && out.parts) {
    const others = out.parts.filter((p) => !keep.has(p));
    if (others.length <= 1) break;
    const drop = new Set(others.slice(0, Math.ceil(others.length / 2)));
    out = { ...out, parts: out.parts.filter((p) => !drop.has(p)) };
  }
  // Documents and notes fill the page: the reply takes what is left.
  if (bytes(out) > TRANSCRIPT_PAGE_BYTES) out = { ...out, text: ofReply };
  if (bytes(out) > TRANSCRIPT_PAGE_BYTES) {
    const at = (out.parts ?? []).flatMap((p, i) => (ending.includes(p) ? [i] : []));
    const both = { text: out.text, parts: at.map((i) => (out.parts![i] as TextPart).text) };
    const less = cutTo(both, TRANSCRIPT_PAGE_BYTES - (bytes(out) - bytes(both)));
    out = { ...out, text: less.text, ...(out.parts ? { parts: out.parts.map((p, i) => (at.includes(i) ? { ...(p as TextPart), text: less.parts[at.indexOf(i)]! } : p)) } : {}) };
  }
  while (bytes(out) > TRANSCRIPT_PAGE_BYTES && out.parts && out.parts.length > 1) out = { ...out, parts: out.parts.slice(Math.ceil(out.parts.length / 2)) };
  return out;
}

export function transcriptPage(all: ThreadMessage[], state: { status: ThreadStatus; lastError: string | null }, before = all.length): TranscriptPage {
  const out: ThreadMessage[] = [];
  let size = 0;
  let from = Math.max(0, Math.min(Math.floor(before), all.length));
  for (; from > 0; from--) {
    const message = fit(all[from - 1]!);
    const next = bytes(message);
    if (size + next > TRANSCRIPT_PAGE_BYTES && out.length > 0) break;
    out.push(message);
    size += next;
  }
  return { messages: out.reverse(), more: from > 0, from, ...state };
}
