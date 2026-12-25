import { type Stats, accessSync, constants, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { foldName } from './safe-write.js';
import type { NamedItem } from './types.js';

/**
 * Files git ignores that a snapshot still carries, added by name
 * (docs/system/self-hosted-cloud.md §25.1): the root `.env*` files and
 * `.context/`, so attachments are there. Dependency folders and CLI dumps
 * inside `.context/` are not.
 */

export const MAX_ENV_FILE_BYTES = 256 * 1024;

/** Inside `.context/`: Sideboard's own state, CLI dumps, the mirror's saved copies, dependencies. */
const CONTEXT_SKIP_DIRS = new Set(['cli', 'mirror', '.sideboard', 'node_modules', '.git']);

/** Pathspecs that keep those out when `.context` is not ignored. */
export const CONTEXT_EXCLUDES = [...CONTEXT_SKIP_DIRS].map((d) => `.context/${d}`);

export interface ByName {
  env: string[];
  context: string[];
  named: NamedItem[];
}

function safeLstat(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function readable(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** Paths a snapshot carries by name although git ignores them, so being ignored is no reason to hold them. */
export function isByNamePath(path: string): boolean {
  const first = path.split('/')[0] ?? '';
  if (path.includes('/')) {
    if (first !== '.context') return false;
    const second = path.split('/')[1] ?? '';
    return !CONTEXT_SKIP_DIRS.has(second) && !path.split('/').includes('node_modules');
  }
  return isEnvName(path);
}

export function isEnvName(name: string): boolean {
  name = foldName(name);
  return name === '.env' || name.startsWith('.env.');
}

export function collectByName(root: string, maxFileBytes: number): ByName {
  const out: ByName = { env: [], context: [], named: [] };
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return out;
  }
  for (const name of names) {
    if (!isEnvName(name)) continue;
    const full = join(root, name);
    const st = safeLstat(full);
    // A link could point anywhere on the Mac: never followed, never read.
    if (!st || !st.isFile()) continue;
    if (st.size > MAX_ENV_FILE_BYTES) out.named.push({ kind: 'oversized', path: name, bytes: st.size, tracked: false });
    else if (!readable(full)) out.named.push({ kind: 'unreadable', path: name });
    else out.env.push(name);
  }
  const ctx = join(root, '.context');
  const ctxStat = safeLstat(ctx);
  if (ctxStat?.isDirectory()) walkContext(root, '.context', maxFileBytes, out);
  out.env.sort();
  out.context.sort();
  return out;
}

function walkContext(root: string, rel: string, maxFileBytes: number, out: ByName): void {
  let entries;
  try {
    entries = readdirSync(join(root, rel), { withFileTypes: true });
  } catch {
    return;
  }
  // A nested repository is named by the snapshot, never walked.
  if (entries.some((e) => e.name === '.git')) {
    out.named.push({ kind: 'nested-repo', path: rel });
    return;
  }
  for (const e of entries) {
    const child = `${rel}/${e.name}`;
    if (e.isDirectory()) {
      if (rel === '.context' && CONTEXT_SKIP_DIRS.has(e.name)) continue;
      if (e.name === 'node_modules') continue;
      walkContext(root, child, maxFileBytes, out);
    } else if (e.isFile() || e.isSymbolicLink()) {
      const st = safeLstat(join(root, child));
      if (!st) continue;
      if (st.isFile() && st.size > maxFileBytes) out.named.push({ kind: 'oversized', path: child, bytes: st.size, tracked: false });
      else if (st.isFile() && !readable(join(root, child))) out.named.push({ kind: 'unreadable', path: child });
      else out.context.push(child);
    }
  }
}
