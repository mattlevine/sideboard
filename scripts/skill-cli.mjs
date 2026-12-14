/**
 * Small helpers the skill scripts share (`.claude/skills/announce-on-x/post.mjs`,
 * `.claude/skills/pr-images/upload.mjs`): flags, the checkout's git paths,
 * JSON files, a secret check, and the command runner. They run in Node
 * without core, so they cannot import it.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

let gitPathsCache = null;
/** This checkout's git common dir and top level, from one `git rev-parse` (empty outside git). */
export function gitPaths() {
  if (gitPathsCache) return gitPathsCache;
  let common = '';
  let top = '';
  try {
    const out = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir', '--show-toplevel'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    [common = '', top = ''] = out.trim().split('\n');
  } catch {
    // not a git checkout
  }
  gitPathsCache = { common, top };
  return gitPathsCache;
}

/** The value after `name` on the command line, or null. */
export function arg(name, argv = process.argv) {
  const index = argv.indexOf(name);
  if (index < 0) return null;
  const value = argv[index + 1];
  if (!value || value.startsWith('--')) return null;
  return value;
}

/** Every value given for a repeated flag (`--image a.png --image b.png`). */
export function args(name, argv = process.argv) {
  const out = [];
  argv.forEach((value, index) => {
    const next = argv[index + 1];
    if (value === name && next && !next.startsWith('--')) out.push(next);
  });
  return out;
}

export function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonAtomic(path, value, mode) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, mode ? { mode } : undefined);
  renameSync(tmp, path);
}

/** A token-shaped string in text that would leave this Mac. */
export function looksSecret(text) {
  return /gh[pousr]_|github_pat_|AKIA|xox[baprs]-|(?:^|[^A-Za-z0-9])sk-|BEGIN [A-Z ]*PRIVATE KEY/i.test(text);
}

/**
 * Run `commands[argv[2]]` when `moduleUrl` is the script node was started
 * with. An error prints its message and exits 1; an unknown command prints usage.
 */
export function runCli(moduleUrl, script, commands) {
  const entry = process.argv[1];
  if (!entry || moduleUrl !== pathToFileURL(entry).href) return;
  const command = process.argv[2];
  const run = Object.hasOwn(commands, command) ? commands[command] : null;
  if (!run) {
    console.error(`Usage: ${script} ${Object.keys(commands).join('|')}`);
    process.exitCode = 1;
    return;
  }
  Promise.resolve()
    .then(run)
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
