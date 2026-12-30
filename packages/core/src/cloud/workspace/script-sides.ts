import type { ParsedSettings } from '../../hook/settings-parse.js';
import { runsOn } from '../../hook/settings-parse.js';
import type { SetupRun } from './setup.js';

/**
 * Which of a repo's run scripts a cloud agent has, and which only the Mac can
 * run (docs/system/self-hosted-cloud.md §25.9, C5): what every cloud turn is
 * told, and what `list_run_scripts` answers there.
 */

export type CloudScripts = { here: { name: string; command: string }[]; macOnly: string[]; hosts: string[] };

const oneLine = (text: string, max: number) => text.replace(/\s+/g, ' ').trim().slice(0, max);

export function cloudScripts(settings: ParsedSettings | null): CloudScripts {
  const all = settings?.runScripts ?? [];
  return {
    here: all.filter((s) => runsOn(s, 'cloud')).map((s) => ({ name: oneLine(s.name, 60), command: oneLine(s.command, 300) })),
    macOnly: all.filter((s) => !runsOn(s, 'cloud')).map((s) => oneLine(s.name, 60)),
    hosts: settings?.macOnly ?? [],
  };
}

export function scriptList(scripts: CloudScripts): string {
  const lines = [
    scripts.here.length ? `Run scripts you can run here, in your own shell from this checkout:\n${scripts.here.map((s) => `- ${s.name}: ${s.command}`).join('\n')}` : 'This repo has no run script for the cloud.',
  ];
  if (scripts.macOnly.length) lines.push(`Mac-only run scripts (${scripts.macOnly.join(', ')}): they cannot run here. Do not run them or their commands.`);
  return lines.join('\n');
}

/** Added to the directive of each cloud turn. `notes: false`: leave_note_for_mac is not offered here. */
export function cloudBriefing(scripts: CloudScripts, setup: SetupRun | null, notes = true): string {
  const lines: string[] = [];
  if (scripts.here.length || scripts.macOnly.length) lines.push(scriptList(scripts));
  if (scripts.macOnly.length && notes) {
    lines.push('When something needs one of those (running and testing the app, say), commit and push your work, then call leave_note_for_mac with the script’s name and one short line saying what to check. It waits for your person, who taps Run; their Mac runs its own script of that name.');
  }
  if (scripts.hosts.length) {
    lines.push(
      `Only your person’s Mac network reaches: ${scripts.hosts.join(', ')}. You cannot reach them from here. Do not try to get around it: never fetch a package of the same name from a public registry or another source instead, and do not change which registry or host the project uses. Do what you can without them, and say in your reply what is left for the Mac.`,
    );
  }
  if (setup && setup.outcome !== 'done') {
    const how = setup.outcome === 'timed-out' ? 'timed out after 15 minutes' : `failed${setup.exitCode === null ? '' : ` (exit ${setup.exitCode})`}`;
    lines.push(`This workspace’s setup ${how}, so dependencies may be missing. Its last lines:\n${setup.tail.slice(-1500)}`);
  }
  return lines.join('\n');
}
