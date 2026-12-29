/**
 * What may be a state file of a cloud automation. A run in the cloud writes
 * these, and they go back to the Mac, so only data is taken: a list of what is
 * allowed, not of what is not. The Mac, the cloud host and the run's machine
 * all ask here. No disk access.
 */
import { posix } from 'node:path';

/** A name with a dot in it needs one of these. */
const DATA_EXTENSIONS = new Set('json jsonl ndjson txt csv tsv log dat state cursor seen last db sqlite sqlite3'.split(' '));

/** Names that a tool reads as its settings or its instructions, whatever they look like. */
const REFUSED_NAMES = new Set(
  (
    'package.json package-lock.json composer.json tsconfig.json jsconfig.json deno.json config.json settings.json ' +
    'settings.local.json mcp.json hooks.json tasks.json launch.json claude.json requirements.txt constraints.txt cmakelists.txt ' +
    'opencode.json mcp-config.json claude_desktop_config.json devcontainer.json firebase.json vercel.json ' +
    'gnumakefile makefile dockerfile rakefile gemfile justfile procfile vagrantfile brewfile jenkinsfile podfile fastfile ' +
    'config crontab hosts authorized_keys known_hosts'
  ).split(' '),
);

/** Folders that agents, editors and package managers run things from. */
const REFUSED_FOLDERS = new Set(
  '.claude .codex .cursor .opencode .gemini .agents .vscode .idea .devcontainer .github .husky node_modules'.split(' '),
);

/** Why this cannot be a state file; null when it can hold data only. */
export function stateFileProblem(path: string, bytes?: Uint8Array): string | null {
  // The Mac's disk does not tell capitals apart.
  const parts = path.toLowerCase().split('/');
  const name = parts.pop() ?? '';
  const data = name.includes('.') ? DATA_EXTENSIONS.has(posix.extname(name).slice(1)) : name.length > 0;
  // With a leading dot too: `.mcp.json`, `.claude.json`.
  if (!data || REFUSED_NAMES.has(name.replace(/^\./, '')) || parts.some((part) => REFUSED_FOLDERS.has(part))) {
    return `A state file holds data only, not code or settings (.json, .txt, .csv, .log, .db or no extension): ${path}`;
  }
  if (bytes?.[0] === 0x23 && bytes[1] === 0x21) return `A state file cannot be a script: ${path}`;
  return null;
}
