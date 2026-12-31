/**
 * Which Vercel team and projects a job reads, when its code does not spell
 * their ids: what it tells the CLI (`--scope`, `--all`), and the link the CLI
 * writes into a folder, which it reads itself. Only ids and names are taken,
 * and no link file is sent.
 */
import { posix } from 'node:path';
import { readNamedFile } from '../named-files.js';
import type { PastRuns } from './past-runs.js';
import { promptNames } from './prompt-names.js';
import { shellCommands } from './shell-words.js';
import type { SourceFile } from './source-model.js';

export const VERCEL_IDS = /\b(team_[A-Za-z0-9]{8,64}|prj_[A-Za-z0-9]{8,64})\b/g;
const TEAM = /^team_[A-Za-z0-9]{8,64}$/;
const PROJECT = /^prj_[A-Za-z0-9]{8,64}$/;
const LINK_BYTES_MAX = 64 * 1024;

/** What the job tells the CLI to read: a team by its name in addresses, and whether all its projects. */
export interface VercelScope {
  /** Null when it names none, or more than one. */
  slug: string | null;
  all: boolean;
  /** Whether a command line starts the CLI, also after `npx` and the like. */
  cli: boolean;
}

const CLI = /(^|\/)(vercel|vc)(@[\w.^~-]*)?$/;
const FLAG = /^(-S|-T|--scope|--team)$/;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/;

/**
 * From the command lines of the job's runs, scripts and prompt, and from code
 * that spells the CLI's flags apart from the program.
 */
export function vercelScope(
  prompt: string,
  past: Pick<PastRuns, 'commands' | 'runTurns'>,
  followed: { cwd: string; shell: { commands: Array<{ argv: string[] }> } },
  sources: readonly SourceFile[],
): VercelScope {
  const slugs = new Set<string>();
  let all = false;
  let cli = false;
  const slug = (value: string | undefined | null) => {
    if (value && SLUG.test(value)) slugs.add(value);
  };
  const flags = (words: readonly string[]) => {
    for (const [i, word] of words.entries()) {
      if (FLAG.test(word)) slug(words[i + 1]);
      else if (/^--(scope|team)=/.test(word)) slug(word.slice(word.indexOf('=') + 1));
      else if (word === '--all') all = true;
    }
  };
  const lines = promptNames(prompt).lines.flatMap((line) => shellCommands(line, { home: '/', cwd: followed.cwd }).commands);
  for (const { argv } of [...past.commands.filter((c) => c.turn < past.runTurns), ...followed.shell.commands, ...lines]) {
    // The CLI itself, or after `npx` and the like.
    const at = argv.slice(0, 3).findIndex((w) => CLI.test(w));
    if (at < 0) continue;
    cli = true;
    flags(argv.slice(at + 1));
  }
  for (const file of sources) {
    const t = file.tokens;
    /** A string as written, with what is put into it where that can be told. */
    const whole = (x: (typeof t)[number], i: number) => (x.pieces ?? []).map((p) => ('text' in p ? p.text : ((p.name !== null ? file.lookup(p.name, i) : null) ?? '$(…)'))).join('');
    const strings = t.flatMap((x, i) => (x.kind === 'str' ? [whole(x, i)] : []));
    if (!strings.some((s) => /(^|[\s/])(vercel|vc)(\s|$)/.test(s))) continue;
    // A command written as one string.
    for (const line of strings) {
      const words = line.split(/\s+/);
      const at = words.findIndex((w) => CLI.test(w));
      // With a flag that says what it reads: a command, not a sentence that names Vercel.
      if (at < 0 || at > 2 || !words.slice(at + 1).some((w) => FLAG.test(w) || /^--(scope|team)=/.test(w) || w === '--all')) continue;
      cli = true;
      flags(words.slice(at + 1));
    }
    const scoped = t.some((x) => x.kind === 'str' && (FLAG.test(x.text) || /^--(scope|team)=/.test(x.text)));
    for (const [i, x] of t.entries()) {
      if (x.kind !== 'str') continue;
      if (FLAG.test(x.text) && t[i + 1]?.text === ',') slug(file.expression(i + 2)?.value);
      else if (/^--(scope|team)=/.test(x.text)) slug(x.text.slice(x.text.indexOf('=') + 1));
      else if (x.text === '--all' && scoped) all = true;
    }
  }
  return { slug: slugs.size === 1 ? [...slugs][0]! : null, all, cli };
}

export interface VercelLink {
  teamId: string | null;
  projects: string[];
  /** The link files read. */
  from: string[];
}

interface Linked {
  orgId?: unknown;
  projectId?: unknown;
  projects?: Array<{ id?: unknown; orgId?: unknown }>;
}

/** The links of exactly these folders; none is searched. Two teams are no team. */
export function linkedVercel(folders: readonly string[], rules: { home: string; privateDirs: readonly string[] }): VercelLink {
  const found: Array<{ team: unknown; project: unknown }> = [];
  const from: string[] = [];
  for (const folder of new Set(folders)) {
    for (const name of ['project.json', 'repo.json']) {
      const path = posix.join(folder, '.vercel', name);
      try {
        const { bytes } = readNamedFile(path, { home: rules.home, role: 'source', maxBytes: LINK_BYTES_MAX, privateDirs: rules.privateDirs });
        const link = JSON.parse(bytes.toString('utf8')) as Linked;
        found.push({ team: link.orgId, project: link.projectId });
        for (const p of Array.isArray(link.projects) ? link.projects : []) found.push({ team: p.orgId ?? link.orgId, project: p.id });
        from.push(path);
      } catch {
        // No link there.
      }
    }
  }
  const teams = [...new Set(found.flatMap((f) => (typeof f.team === 'string' && TEAM.test(f.team) ? [f.team] : [])))];
  const teamId = teams.length === 1 ? teams[0]! : null;
  const projects = found.flatMap((f) => (teamId && f.team === teamId && typeof f.project === 'string' && PROJECT.test(f.project) ? [f.project] : []));
  return { teamId, projects: [...new Set(projects)].sort(), from };
}
