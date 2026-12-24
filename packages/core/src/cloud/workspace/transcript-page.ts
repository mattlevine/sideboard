import type { ThreadMessage, ThreadStatus } from '../../types/thread.js';

/**
 * One page of a cloud chat (docs/system/self-hosted-cloud.md §18.7): the
 * newest messages that fit, in the shape the Mac stores them.
 */

export const TRANSCRIPT_PAGE_BYTES = 180 * 1024;

export type TranscriptPage = { messages: ThreadMessage[]; more: boolean; status: ThreadStatus; lastError: string | null };

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Every string cut to `max` characters, at any depth. */
function clipStrings(value: unknown, max: number): unknown {
  if (typeof value === 'string') return value.length > max ? `${value.slice(0, max)}\n[…clipped…]` : value;
  if (Array.isArray(value)) return value.map((v) => clipStrings(v, max));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clipStrings(v, max)]));
  return value;
}

/** A single message over the page size is clipped to fit, so a page is never larger than a frame carries. */
function fit(message: ThreadMessage): ThreadMessage {
  let out = message;
  for (let max = 16_000; bytes(out) > TRANSCRIPT_PAGE_BYTES && max >= 64; max = Math.floor(max / 2)) out = clipStrings(message, max) as ThreadMessage;
  // Too many parts even so: keep the text and the newest ones.
  while (bytes(out) > TRANSCRIPT_PAGE_BYTES && out.parts && out.parts.length > 1) out = { ...out, parts: out.parts.slice(Math.ceil(out.parts.length / 2)) };
  return out;
}

export function transcriptPage(all: ThreadMessage[], state: { status: ThreadStatus; lastError: string | null }): TranscriptPage {
  const out: ThreadMessage[] = [];
  let size = 0;
  for (let i = all.length - 1; i >= 0; i--) {
    const message = fit(all[i]!);
    const next = bytes(message);
    if (size + next > TRANSCRIPT_PAGE_BYTES && out.length > 0) return { messages: out.reverse(), more: true, ...state };
    out.push(message);
    size += next;
  }
  return { messages: out.reverse(), more: false, ...state };
}
