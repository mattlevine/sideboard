import { type Stats, accessSync, constants, lstatSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { foldName } from './safe-write.js';
import type { NamedItem } from './types.js';

/**
 * Files git ignores that a snapshot still carries, added by name
 * (docs/system/self-hosted-cloud.md §25.1): `.context/`, so attachments are
 * there. Dependency folders and CLI dumps inside it are not. Env files are not
 * added: they travel on their own path (§25.5).
 */

/** Inside `.context/`: Sideboard's own state, CLI dumps, the mirror's saved copies, dependencies. */
const CONTEXT_SKIP_DIRS = new Set(['cli', 'mirror', '.sideboard', 'node_modules', '.git']);

/** Pathspecs that keep those out when `.context` is not ignored. */
export const CONTEXT_EXCLUDES = [...CONTEXT_SKIP_DIRS].map((d) => `.context/${d}`);

export interface ByName {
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

/** `.context/` paths, carried although git ignores them, and root env names: being ignored is no reason to hold either. */
export function isByNamePath(path: string): boolean {
  const parts = path.split('/').map(foldName);
  if (parts.length > 1) {
    if (parts[0] !== '.context') return false;
    return !CONTEXT_SKIP_DIRS.has(parts[1] ?? '') && !parts.includes('node_modules');
  }
  return isEnvName(path);
}

export function isEnvName(name: string): boolean {
  name = foldName(name);
  return name === '.env' || name.startsWith('.env.');
}

export function collectByName(root: string, maxFileBytes: number): ByName {
  const out: ByName = { context: [], named: [] };
  if (safeLstat(join(root, '.context'))?.isDirectory()) walkContext(root, '.context', maxFileBytes, out);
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
      if (foldName(rel) === '.context' && CONTEXT_SKIP_DIRS.has(foldName(e.name))) continue;
      if (foldName(e.name) === 'node_modules') continue;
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
