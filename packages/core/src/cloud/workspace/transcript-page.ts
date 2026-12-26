import type { MessagePart, ThreadMessage, ThreadStatus } from '../../types/thread.js';
import { isShownCall } from '../cloud-docs.js';

/**
 * One page of a cloud chat (docs/system/self-hosted-cloud.md §18.7): the
 * newest messages that fit, in the shape the Mac stores them. `from` is where
 * the page starts; ask `before: from` for the one older than it.
 */

export const TRANSCRIPT_PAGE_BYTES = 180 * 1024;
/**
 * What one turn's documents and notes may add up to, so a page carries them
 * whole with room for the rest of the turn. A cloud tool refuses past it
 * (show-tools.ts).
 */
export const SHOWN_BYTES = TRANSCRIPT_PAGE_BYTES - 32 * 1024;

export type TranscriptPage = { messages: ThreadMessage[]; more: boolean; from: number; status: ThreadStatus; lastError: string | null };

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Every string cut to `max` characters, at any depth. */
function clipStrings(value: unknown, max: number): unknown {
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max)}\n[…clipped…]` : value;
  if (Array.isArray(value)) return value.map((v) => clipStrings(v, max));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clipStrings(v, max)]));
  return value;
}

/** A call whose input is what the person is shown. A refused one showed nothing. */
const shown = (p: MessagePart) => p.type === 'tool' && p.status !== 'error' && isShownCall(p.name, p.input);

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
 * tool refuses first) are cut, the oldest first.
 */
function withinShare(parts: MessagePart[]): MessagePart[] {
  const out = [...parts];
  let total = out.reduce((sum, p) => sum + (shown(p) ? bytes(p) : 0), 0);
  for (const [i, part] of out.entries()) {
    if (total <= SHOWN_BYTES) break;
    if (!shown(part)) continue;
    const size = bytes(part);
    out[i] = cutTo(part, Math.max(1024, SHOWN_BYTES - (total - size)));
    total += bytes(out[i]) - size;
  }
  return out;
}

/**
 * A single message over the page size is cut to fit, so a page is never larger
 * than a frame carries. What the person was shown goes last: tool results and
 * other inputs are cut first.
 */
function fit(message: ThreadMessage): ThreadMessage {
  if (bytes(message) <= TRANSCRIPT_PAGE_BYTES) return message;
  const { parts: all, ...rest } = message;
  const parts = all && withinShare(all);
  let out: ThreadMessage = parts ? { ...rest, parts } : rest;
  for (let max = 16_000; bytes(out) > TRANSCRIPT_PAGE_BYTES && max >= 64; max = Math.floor(max / 2)) {
    out = { ...(clipStrings(rest, max) as typeof rest), ...(parts ? { parts: parts.map((p) => (shown(p) ? p : (clipStrings(p, max) as MessagePart))) } : {}) };
  }
  // Too many parts even so: drop the oldest that show nothing, keeping the newest of them.
  while (bytes(out) > TRANSCRIPT_PAGE_BYTES && out.parts) {
    const others = out.parts.filter((p) => !shown(p));
    if (others.length <= 1) break;
    const drop = new Set(others.slice(0, Math.ceil(others.length / 2)));
    out = { ...out, parts: out.parts.filter((p) => !drop.has(p)) };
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
