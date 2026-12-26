import { posix } from 'node:path';
import { mgit, mgitBytes, splitNul, type GitCtx } from './git.js';
import { foldName } from './safe-write.js';
import type { TreeChange } from './tree-ops.js';

/**
 * Held until the person looks (docs/system/self-hosted-cloud.md §25.1): what the
 * other side changed in files that run by themselves on this machine, or that
 * would replace something it keeps. These are never written by an apply; the
 * incoming version stays in the store.
 */

/** Folders (or a file, or a link, of that name) whose contents tools load and run on their own. */
const HELD_NAMES = [
  '.claude', '.codex', '.cursor', '.sideboard', '.conductor', '.vscode', '.husky',
  '.opencode', '.gemini', '.zed', '.idea', '.devcontainer',
  // Hook managers' own folders (the hook scripts they run).
  '.lefthook', '.lefthook-local',
];
const HELD_FILES = [
  '.mcp.json', '.envrc', '.gitattributes', '.gitmodules', '.lfsconfig', 'opencode.json', 'opencode.jsonc',
  // Git-hook managers: what their config says runs from the hooks they install.
  '.pre-commit-config.yaml',
];
/** lefthook's config, with or without the dot and `-local`, in every format it reads. */
const LEFTHOOK_CONFIG = /^\.?lefthook(-local)?\.(ya?ml|toml|jsonc?)$/;
/** `.github/<x>`: hooks that agents run, and workflows. */
const HELD_GITHUB = ['hooks', 'workflows'];

export type HeldReason = 'runs-by-itself' | 'env-file' | 'link' | 'hooks' | 'ignored-here' | 'exists-here';

const segs = (path: string) => path.split('/').map(foldName);

/**
 * Names are folded the way the Mac's file system folds them, so a look-alike
 * (`.mcp.jſon`, `.Claude`) is the held name. Any segment counts, the last too:
 * a link named `.claude` is the folder. `hooksDirs` are folders git runs hooks
 * from here (`core.hooksPath`), relative to the checkout.
 */
export function heldReason(path: string, hooksDirs: readonly string[] = []): HeldReason | null {
  const parts = segs(path);
  const name = parts[parts.length - 1] ?? '';
  if (name === '.env' || name.startsWith('.env.')) return 'env-file';
  if (HELD_FILES.includes(name) || LEFTHOOK_CONFIG.test(name)) return 'runs-by-itself';
  if (parts.some((s) => HELD_NAMES.includes(s))) return 'runs-by-itself';
  for (let i = 0; i + 1 < parts.length; i++) if (parts[i] === '.github' && HELD_GITHUB.includes(parts[i + 1] ?? '')) return 'runs-by-itself';
  for (const dir of hooksDirs) {
    const d = segs(dir);
    if (d.length > 0 && d.every((s, i) => parts[i] === s)) return 'hooks';
  }
  return null;
}

export const isHeldPath = (path: string, hooksDirs: readonly string[] = []): boolean => heldReason(path, hooksDirs) !== null;

/**
 * Where a link leads, followed through the tree's own links (not read as text:
 * `sub/up -> ..` and `outside -> sub/up/..` climb out together). Null when it
 * leaves the checkout or is absolute.
 */
function resolveThrough(base: string[], target: string, links: ReadonlyMap<string, string>, depth = 0): string[] | null {
  if (target.startsWith('/') || /^[A-Za-z]:[\\/]/.test(target) || depth > 40) return null;
  // Everything is compared as the file system compares it, so `sub/UP` is the link `sub/up`.
  const out = base.map(foldName);
  for (const raw of target.split('/')) {
    const part = raw === '..' ? raw : foldName(raw);
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    out.push(part);
    const hop = links.get(out.join('/'));
    if (hop !== undefined) {
      out.pop();
      const next = resolveThrough(out, hop, links, depth + 1);
      if (!next) return null;
      out.length = 0;
      out.push(...next);
    }
  }
  return out;
}

const folded = new WeakMap<ReadonlyMap<string, string>, ReadonlyMap<string, string>>();
function foldedLinks(links: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
  let f = folded.get(links);
  if (!f) {
    f = new Map([...links].map(([k, v]) => [k.split('/').map(foldName).join('/'), v] as const));
    folded.set(links, f);
  }
  return f;
}

/** A link that reaches a held place, or leaves the checkout: the other side can then write through it later. */
export function heldLinkTarget(
  linkPath: string,
  target: string,
  links: ReadonlyMap<string, string> = new Map(),
  hooksDirs: readonly string[] = [],
): boolean {
  const dir = posix.dirname(linkPath).split('/').filter((p) => p && p !== '.');
  const resolved = resolveThrough(dir, target, foldedLinks(links));
  if (!resolved) return true;
  // The name it is written with counts too: a link to `.claude/x` is held even where `.claude` is itself a link elsewhere.
  const lexical = posix.normalize(posix.join(dir.join('/') || '.', target));
  return heldReason(resolved.join('/'), hooksDirs) !== null || heldReason(lexical, hooksDirs) !== null;
}

/** Every link in a tree and where it points, read from the store. */
export async function readLinks(store: GitCtx, tree: string): Promise<Map<string, string>> {
  const ls = await mgit(store, ['ls-tree', '-r', '-z', '--full-tree', tree]);
  const links: { path: string; sha: string }[] = [];
  for (const rec of splitNul(ls.stdout)) {
    const tab = rec.indexOf('\t');
    const [mode = '', , sha = ''] = rec.slice(0, tab).split(' ');
    if (mode === '120000') links.push({ path: rec.slice(tab + 1), sha });
  }
  const out = new Map<string, string>();
  if (links.length === 0) return out;
  const batch = await mgitBytes(store, ['cat-file', '--batch'], { input: `${links.map((l) => l.sha).join('\n')}\n` });
  // Each answer is "<sha> blob <size>\n<content>\n"; sizes are in bytes.
  let at = 0;
  for (const l of links) {
    const eol = batch.indexOf(0x0a, at);
    const size = Number(batch.subarray(at, eol).toString().split(' ')[2]);
    out.set(l.path, batch.subarray(eol + 1, eol + 1 + size).toString('utf8'));
    at = eol + 1 + size + 1;
  }
  return out;
}

export interface HeldPath {
  path: string;
  reason: HeldReason;
}

/** The held ones among the changes a tree brings (`tree` is the tree they lead to). */
export async function heldAmong(
  store: GitCtx,
  changes: TreeChange[],
  allow: ReadonlySet<string>,
  tree: string,
  hooksDirs: readonly string[] = [],
): Promise<HeldPath[]> {
  const out: HeldPath[] = [];
  let links: Map<string, string> | null = null;
  for (const c of changes) {
    if (allow.has(c.path)) continue;
    const reason = heldReason(c.path, hooksDirs);
    if (reason) {
      out.push({ path: c.path, reason });
      continue;
    }
    if (c.b?.mode === '120000') {
      links ??= await readLinks(store, tree);
      const target = links.get(c.path) ?? '';
      if (heldLinkTarget(c.path, target, links, hooksDirs)) out.push({ path: c.path, reason: 'link' });
    }
  }
  return out;
}
