import { posix } from 'node:path';
import { mgit, type GitCtx } from './git.js';
import type { TreeChange } from './tree-ops.js';

/**
 * Held until the person looks (docs/system/self-hosted-cloud.md §25.1): what the
 * other side changed in files that run by themselves on this machine. These
 * are never written by an apply; the incoming version stays in the store.
 */

/** Folders (or a file, or a link, of that name) whose contents tools load and run on their own. */
const HELD_NAMES = [
  '.claude', '.codex', '.cursor', '.sideboard', '.conductor', '.vscode', '.husky',
  '.opencode', '.gemini', '.zed', '.idea', '.devcontainer',
];
const HELD_FILES = ['.mcp.json', '.envrc', '.gitattributes', '.gitmodules', 'opencode.json'];

export type HeldReason = 'runs-by-itself' | 'env-file' | 'link';

const fold = (s: string) => s.normalize('NFC').toLowerCase();

/** Case-insensitive, as the Mac's file system is: `.Claude/` is `.claude/`. Any segment counts, the last too: a link named `.claude` is the folder. */
export function heldReason(path: string): HeldReason | null {
  const segments = fold(path).split('/');
  const name = segments[segments.length - 1] ?? '';
  if (name === '.env' || name.startsWith('.env.')) return 'env-file';
  if (HELD_FILES.includes(name)) return 'runs-by-itself';
  if (segments.some((s) => HELD_NAMES.includes(s))) return 'runs-by-itself';
  return null;
}

export const isHeldPath = (path: string): boolean => heldReason(path) !== null;

/** A link that reaches a held place, or leaves the checkout: the other side can then write through it later. */
export function heldLinkTarget(linkPath: string, target: string): boolean {
  if (target.startsWith('/') || /^[A-Za-z]:[\\/]/.test(target)) return true;
  const resolved = posix.normalize(posix.join(posix.dirname(linkPath), target));
  if (resolved === '..' || resolved.startsWith('../')) return true;
  return heldReason(resolved) !== null;
}

export interface HeldPath {
  path: string;
  reason: HeldReason;
}

/** The held ones among the changes a tree brings, reading links' targets from the store. */
export async function heldAmong(store: GitCtx, changes: TreeChange[], allow: ReadonlySet<string>): Promise<HeldPath[]> {
  const out: HeldPath[] = [];
  for (const c of changes) {
    if (allow.has(c.path)) continue;
    const reason = heldReason(c.path);
    if (reason) {
      out.push({ path: c.path, reason });
      continue;
    }
    if (c.b?.mode === '120000') {
      const target = (await mgit(store, ['cat-file', 'blob', c.b.sha], { reject: false })).stdout;
      if (heldLinkTarget(c.path, target)) out.push({ path: c.path, reason: 'link' });
    }
  }
  return out;
}
