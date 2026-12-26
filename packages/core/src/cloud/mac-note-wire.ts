/**
 * A note a cloud turn leaves for the Mac (docs/system/self-hosted-cloud.md
 * §25.3, §25.9, C5): the name of one run script, and a line saying why. It
 * carries no command: the Mac runs what its own settings call that name, when
 * the person taps Run, and the line is only shown to them. No Node APIs: every
 * client reads it.
 */

export type CloudNote = {
  noteId: string;
  chatId: string;
  /** A run script's name. The command is the Mac's own. */
  script: string;
  /** The cloud agent's reason. Shown as its words, sent to no agent. */
  text: string;
  /** The branch the work was on, and its commit. */
  branch: string;
  sha: string;
  at: number;
};

/** What Run would do with a note on this Mac, shown before the person taps (`cloud/mac-note-run.ts`). */
export type NotePreview = {
  script: string;
  /** This Mac's command for that name; null where its settings have none. */
  command: string | null;
  /** This Mac's setup command; null where it has none. */
  setup: string | null;
  commit: string;
  /** The chat whose checkout it runs in; `threadId` null for a new workspace. */
  target: { threadId: string | null; title: string };
  /** Files the branch changes that run by themselves: not brought into the checkout. */
  held: string[];
  /** Git LFS files in the commit: they arrive as pointers, not their contents. */
  lfs: string[];
  /** Why nothing can run here, or null. */
  problem: string | null;
  /** What was shown, so a tap acts on exactly that or not at all. */
  seen: string;
};

export const NOTE_MAX = 500;
export const SCRIPT_NAME_MAX = 60;
/** A workspace keeps its newest ones. */
export const NOTES_KEPT = 20;

/**
 * Characters a person does not see and a model may read: controls, format and
 * direction characters, everything default-ignorable (tag characters, variation
 * selectors, word joiners, soft hyphens, fillers), private-use and unassigned
 * ones, and the blank braille pattern.
 */
const UNSEEN = /[\p{Default_Ignorable_Code_Point}\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\u2800]/gu;

/** One line of exactly what can be seen. */
export function visibleText(value: unknown, max: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').replace(UNSEEN, '').replace(/ +/g, ' ').trim().slice(0, max);
}

export const noteText = (value: unknown): string => visibleText(value, NOTE_MAX);

/** A branch name safe to hand to git, or ''. */
export function noteBranch(value: unknown): string {
  const name = typeof value === 'string' ? value : '';
  return /^(?![-/.])[A-Za-z0-9._/+-]{1,200}$/.test(name) && !name.includes('..') && name !== 'HEAD' ? name : '';
}

export function parseNote(body: Record<string, unknown>, at: number): CloudNote | null {
  const noteId = typeof body.noteId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(body.noteId) ? body.noteId : '';
  const script = visibleText(body.script, SCRIPT_NAME_MAX);
  if (!noteId || !script) return null;
  return {
    noteId,
    chatId: typeof body.chatId === 'string' ? body.chatId.slice(0, 64) : '',
    script,
    text: noteText(body.text),
    branch: noteBranch(body.branch),
    sha: typeof body.sha === 'string' && /^[0-9a-f]{7,40}$/.test(body.sha) ? body.sha : '',
    at,
  };
}

/** The newest notes of a row, by id: one per chat and script, the latest, so leaving it again replaces it. */
export function keepNotes(notes: Record<string, CloudNote>): Record<string, CloudNote> {
  const latest = new Map<string, CloudNote>();
  for (const n of Object.values(notes).sort((a, b) => a.at - b.at)) latest.set(`${n.chatId}\n${n.script}`, n);
  const kept = [...latest.values()].sort((a, b) => b.at - a.at).slice(0, NOTES_KEPT);
  return Object.fromEntries(kept.map((n) => [n.noteId, n]));
}
