import { noteBranch, noteText, SCRIPT_NAME_MAX, visibleText, type CloudNote } from '../mac-note-wire.js';
import { agentOutput, type AsAgent } from './repo-probe.js';
import type { CloudScripts } from './script-sides.js';
import { newId, type WorkspaceStore } from './workspace-store.js';
import type { WorkspaceEvent } from './wire.js';

/** `leave_note_for_mac` (docs/system/self-hosted-cloud.md §25.9, C5): record the note and tell the person's devices. */

export type NoteDeps = {
  store: WorkspaceStore;
  as: AsAgent;
  /** The branch this workspace was made on. */
  branch: string;
  scripts(): Promise<CloudScripts>;
  forward(events: WorkspaceEvent[]): void;
  now(): number;
};

export async function leaveNote(deps: NoteDeps, chatId: string, scriptName: string, reason: string): Promise<string> {
  const script = visibleText(scriptName, SCRIPT_NAME_MAX);
  const scripts = await deps.scripts();
  const names = [...scripts.macOnly, ...scripts.here.map((s) => s.name)];
  if (!names.includes(script)) {
    return names.length
      ? `This repository has no run script named "${script}". Its run scripts: ${names.join(', ')}. The Mac runs only a script by name; say anything else in your reply.`
      : 'This repository has no run script, and the Mac runs only a script by name. Say what your person should do in your reply.';
  }
  const text = noteText(reason);
  if (!text) return 'Say why in a few words your person can read.';
  const git = (args: string[]) => agentOutput(deps.as, ['git', '-c', 'core.fsmonitor=false', ...args]).then((s) => s.trim(), () => '');
  const branch = noteBranch(await git(['rev-parse', '--abbrev-ref', 'HEAD'])) || noteBranch(deps.branch);
  const sha = await git(['rev-parse', '--short=12', 'HEAD']);
  // Whether GitHub has the commit: the Mac has no other way to the work.
  const pushed = sha !== '' && (await git(['branch', '-r', '--contains', 'HEAD'])) !== '';
  const dirty = (await git(['status', '--porcelain'])) !== '';
  const replaces = Object.values(deps.store.allNotes()).some((n) => n.chatId === chatId && n.script === script);
  const note: CloudNote = { noteId: newId('n_'), chatId, script, text, branch, sha, at: deps.now() };
  deps.forward(
    deps.store.commit(() => {
      deps.store.putNote(note);
      return { events: [['note', note]] };
    }),
  );
  const warn = !pushed || dirty ? ' Your latest work is not all on GitHub: commit and push it, or the Mac runs an older copy.' : '';
  return `Left for the Mac.${replaces ? ' It replaces the note you left before for this script.' : ''} It waits in Needs you until your person taps Run, which runs their own Mac’s "${script}"; you will not hear back in this turn.${warn}`;
}
