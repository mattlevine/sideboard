import type { Thread } from '../types/thread.js';
import { clip, listPhoneMessages } from './phone-transcript.js';

const PREVIEW_LIMIT = 90;

export function lastErrorField(thread: Thread): { lastError?: string } {
  if (thread.status !== 'error' && thread.status !== 'broken') return {};
  const text = thread.lastError?.replace(/\s+/g, ' ').trim();
  return text ? { lastError: clip(text, 400) } : {};
}

/**
 * One line of prose for a list row. The row is plain text, so markdown marks
 * (`**bold**`, backticks, link syntax, list bullets) would show as symbols.
 */
export function phonePreviewText(text: string): string {
  return text
    .replace(/```sb-artifact\n([^\n]*)[\s\S]*?```/g, '$1')
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}


/**
 * Last visible message, as one plain line for the list. A reply that is only a
 * screenshot previews as its file name, the way a markdown image previews as its alt text.
 */
export function previewOf(thread: Thread): string {
  const last = listPhoneMessages(thread).at(-1);
  if (!last) return '';
  const text = phonePreviewText(last.text) || (last.images ?? []).map((path) => path.split('/').pop() ?? path).join(', ');
  return clip(text, PREVIEW_LIMIT);
}
