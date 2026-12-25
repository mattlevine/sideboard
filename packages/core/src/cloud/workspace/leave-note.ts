import { noteBranch, noteText, type CloudNote } from '../mac-note-wire.js';
import { agentOutput, type AsAgent } from './repo-probe.js';
import { newId, type WorkspaceStore } from './workspace-store.js';
import type { WorkspaceEvent } from './wire.js';

/** `leave_note_for_mac` (docs/system/self-hosted-cloud.md §25.9, C5): record the note and tell the person's devices. */

export type NoteDeps = {
  store: WorkspaceStore;
  as: AsAgent;
  /** The branch this workspace was made on. */
  branch: string;
  forward(events: WorkspaceEvent[]): void;
  now(): number;
};

export async function leaveNote(deps: NoteDeps, chatId: string, value: string): Promise<string> {
  const text = noteText(value);
  if (!text) return 'There is nothing to leave: write one short line saying what the Mac should do.';
  const git = (args: string[]) => agentOutput(deps.as, ['git', '-c', 'core.fsmonitor=false', ...args]).then((s) => s.trim(), () => '');
  const branch = noteBranch(await git(['rev-parse', '--abbrev-ref', 'HEAD'])) || noteBranch(deps.branch);
  const sha = await git(['rev-parse', '--short=12', 'HEAD']);
  // Whether GitHub has the commit: the Mac has no other way to the work.
  const pushed = sha !== '' && (await git(['branch', '-r', '--contains', 'HEAD'])) !== '';
  const dirty = (await git(['status', '--porcelain'])) !== '';
  const same = Object.values(deps.store.allNotes()).find((n) => n.chatId === chatId && n.text === text && n.sha === sha);
  if (!same) {
    const note: CloudNote = { noteId: newId('n_'), chatId, text, branch, sha, at: deps.now() };
    deps.forward(
      deps.store.commit(() => {
        deps.store.putNote(note);
        return { events: [['note', note]] };
      }),
    );
  }
  const warn = !pushed || dirty ? ' Your latest work is not all on GitHub: commit and push it, or the Mac runs an older copy.' : '';
  return `${same ? 'That note is already waiting' : 'Left for the Mac'}. It waits in Needs you until your person taps Run; you will not hear back in this turn.${warn}`;
}
