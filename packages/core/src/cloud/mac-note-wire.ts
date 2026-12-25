/**
 * A note a cloud turn leaves for the Mac (docs/system/self-hosted-cloud.md
 * §25.3, §25.9, C5): a short line about something only the Mac can do, such
 * as running the app. It is the agent's words and nothing else: no tool call,
 * command or setting. It waits in Needs you, and nothing starts until the
 * person taps Run. No Node APIs: every client reads it.
 */

export type CloudNote = {
  noteId: string;
  chatId: string;
  text: string;
  /** The branch the work was on, and its commit. */
  branch: string;
  sha: string;
  at: number;
};

export const NOTE_MAX = 500;
/** A workspace keeps its newest ones. */
export const NOTES_KEPT = 20;

/** One line, shown to the person in full before they run it: no control or direction characters to hide any of it. */
export function noteText(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, NOTE_MAX);
}

/** A branch name safe to hand to git, or ''. */
export function noteBranch(value: unknown): string {
  const name = typeof value === 'string' ? value : '';
  return /^(?![-/.])[A-Za-z0-9._/+-]{1,200}$/.test(name) && !name.includes('..') && name !== 'HEAD' ? name : '';
}

export function parseNote(body: Record<string, unknown>, at: number): CloudNote | null {
  const noteId = typeof body.noteId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.noteId) ? body.noteId : '';
  const text = noteText(body.text);
  if (!noteId || !text) return null;
  return {
    noteId,
    chatId: typeof body.chatId === 'string' ? body.chatId.slice(0, 64) : '',
    text,
    branch: noteBranch(body.branch),
    sha: typeof body.sha === 'string' && /^[0-9a-f]{7,40}$/.test(body.sha) ? body.sha : '',
    at,
  };
}

/** The newest notes of a row, by id. */
export function keepNotes(notes: Record<string, CloudNote>): Record<string, CloudNote> {
  const kept = Object.values(notes)
    .sort((a, b) => b.at - a.at)
    .slice(0, NOTES_KEPT);
  return Object.fromEntries(kept.map((n) => [n.noteId, n]));
}
