import { lstat, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionFile } from './append-only.js';

/**
 * Where a Claude or Codex session lives on disk, and which files of it travel
 * (docs/system/self-hosted-cloud.md §25.2). Measured on Claude Code 2.1.347
 * and 2.1.358 and Codex 0.177.4 and 0.180.0.
 *
 * Paths here are relative to a session root, the same on both machines, so a
 * receiver puts them under its own root:
 * - Claude: `<claudeHome>/projects/<encoded cwd>/`, the directory name of the
 *   receiver's own checkout. Files: `<id>.jsonl`, and `<id>/subagents/**` and
 *   `<id>/tool-results/**` (subagent transcripts, large tool results).
 * - Codex: `<codexHome>/sessions/`. Files: `YYYY/MM/DD/rollout-<time>-<id>.jsonl`.
 *   Its SQLite indexes are not needed to resume.
 */

export type MirrorHarness = 'claude' | 'codex';

/**
 * Lower-case only, as both CLIs write ids. A name is one exact string on every
 * machine: the Mac's disk (APFS) does not tell `<id>.jsonl` from `<ID>.JSONL`,
 * so a name that differs only by case would be the same file there and a
 * different one here, and a check that compares names exactly would skip it.
 */
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** More than a real session has; stops a folder of millions of files from being walked. */
export const MAX_SESSION_FILES = 5000;

/** Claude keeps this many characters of the encoded name, then a hash. */
const CLAUDE_DIR_NAME_MAX = 200;

/** Claude Code's string hash (`h * 31 + c`, 32-bit), as it names an over-long directory. */
function claudeNameHash(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = ((h << 5) - h + text.charCodeAt(i)) | 0;
  return h;
}

/**
 * The folder name Claude Code keeps a checkout's sessions in: every character
 * but a letter or digit becomes `-`; past 200 characters it is cut there and
 * followed by `-` and the base-36 hash of the original path (measured: both
 * versions, with dots, spaces, accents and a 241-character path).
 */
export function claudeProjectDirName(cwd: string): string {
  const name = cwd.replace(/[^a-zA-Z0-9]/g, '-');
  return name.length <= CLAUDE_DIR_NAME_MAX ? name : `${name.slice(0, CLAUDE_DIR_NAME_MAX)}-${Math.abs(claudeNameHash(cwd)).toString(36)}`;
}

export function assertSessionId(id: string): void {
  if (!SESSION_ID.test(id)) throw new Error(`not a session id: ${JSON.stringify(id)}`);
}

/** The root a harness keeps sessions under (Claude: for this checkout), through any link in `cwd` as the CLI itself sees it. */
export async function sessionRoot(harness: MirrorHarness, configHome: string, cwd: string): Promise<string> {
  if (harness === 'codex') return join(configHome, 'sessions');
  const real = await realpath(cwd).catch(() => cwd);
  return join(configHome, 'projects', claudeProjectDirName(real));
}

// No `i` flag: only the exact names the CLIs write (see SESSION_ID).
const CLAUDE_FILE = (id: string) => new RegExp(`^${id}(\\.jsonl|/(subagents|tool-results)/[^/]+(/[^/]+)*)$`);
const CODEX_FILE = (id: string) => new RegExp(`^\\d{4}/\\d{2}/\\d{2}/rollout-[^/]*-${id}\\.jsonl$`);

/**
 * May this relative path be part of session `id`? The receiver takes nothing
 * else: a session folder can hold saved approvals or settings, which are the
 * Mac's to give and not the cloud's to write.
 */
export function isSessionPath(harness: MirrorHarness, id: string, path: string): boolean {
  assertSessionId(id);
  return (harness === 'claude' ? CLAUDE_FILE(id) : CODEX_FILE(id)).test(path);
}

async function walk(dir: string, prefix: string, out: SessionFile[], depth: number): Promise<void> {
  if (depth > 8 || out.length >= MAX_SESSION_FILES) return;
  // Not a link, here or above: `readdir` would follow it out of the session.
  if (!(await lstat(dir).catch(() => null))?.isDirectory()) return;
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    if (out.length >= MAX_SESSION_FILES) return;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, `${prefix}${entry.name}/`, out, depth + 1);
    else if (entry.isFile()) out.push({ path: `${prefix}${entry.name}`, size: (await lstat(full)).size });
  }
}

/**
 * The rollout files of Codex session `id` under `sessionsRoot` (`<codexHome>/sessions`), as paths relative to it.
 * Only the date folders are listed, and only this id's file is stat-ed: `sessions/` holds every session there is.
 */
export async function codexRollouts(sessionsRoot: string, id: string): Promise<SessionFile[]> {
  assertSessionId(id);
  const found: SessionFile[] = [];
  const dirs = async (path: string, shape: RegExp) =>
    (await readdir(path, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory() && shape.test(e.name)).map((e) => e.name);
  for (const y of await dirs(sessionsRoot, /^\d{4}$/)) {
    for (const m of await dirs(join(sessionsRoot, y), /^\d{2}$/)) {
      for (const d of await dirs(join(sessionsRoot, y, m), /^\d{2}$/)) {
        const day = join(sessionsRoot, y, m, d);
        for (const entry of await readdir(day, { withFileTypes: true }).catch(() => [])) {
          const path = `${y}/${m}/${d}/${entry.name}`;
          if (entry.isFile() && isSessionPath('codex', id, path)) found.push({ path, size: (await lstat(join(day, entry.name))).size });
        }
      }
    }
  }
  return found;
}

/** The files of session `id` under `configHome`, as the sender lists them. Links are not followed. Sorted by path. */
export async function listSessionFiles(harness: MirrorHarness, configHome: string, cwd: string, id: string): Promise<SessionFile[]> {
  assertSessionId(id);
  const root = await sessionRoot(harness, configHome, cwd);
  const found: SessionFile[] = [];
  if (harness === 'claude') {
    const main = await lstat(join(root, `${id}.jsonl`)).catch(() => null);
    if (main?.isFile()) found.push({ path: `${id}.jsonl`, size: main.size });
    if ((await lstat(join(root, id)).catch(() => null))?.isDirectory()) {
      for (const sub of ['subagents', 'tool-results']) await walk(join(root, id, sub), `${id}/${sub}/`, found, 0);
    }
  } else {
    found.push(...(await codexRollouts(root, id)));
  }
  return found.filter((f) => isSessionPath(harness, id, f.path)).sort((a, b) => (a.path < b.path ? -1 : 1));
}
