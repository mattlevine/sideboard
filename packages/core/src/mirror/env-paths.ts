import { lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { mayHoldSecret, secretFile } from '../cloud/env-files/filter.js';
import { listedEnvFiles } from '../cloud/env-files/listed.js';
import { MAX_ENV_FILE_BYTES } from '../cloud/env-files/wire.js';
import { isScrubName } from './env-scrub.js';
import { mgit, mgitBytes, splitNul, type GitCtx } from './git.js';
import { unsafeTreePath } from './safe-write.js';
import { diffTrees, EMPTY_TREE, type TreeEntry } from './tree-ops.js';

/**
 * An env file that is not committed never goes into a snapshot: it travels on
 * its own path (docs/system/self-hosted-cloud.md §25.5, C4). A committed one is
 * a repository file, and goes with the repository.
 */

/** HEAD, and the other side of a stopped merge, rebase, cherry-pick or revert. */
const TIPS = ['HEAD', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD'];

/** The blobs those commits hold at these paths. */
async function committedBlobs(checkout: string, paths: string[]): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (paths.length === 0) return out;
  for (const tip of TIPS) {
    const r = await mgit({ gitDir: '' }, ['ls-tree', '-r', '-z', '--full-tree', tip, '--', ...paths], { cwd: checkout, reject: false });
    if (r.exitCode !== 0) continue;
    for (const rec of splitNul(r.stdout)) {
      const tab = rec.indexOf('\t');
      const path = rec.slice(tab + 1);
      out.set(path, (out.get(path) ?? new Set()).add(rec.slice(0, tab).split(' ')[2]!));
    }
  }
  return out;
}

/** Which of these paths one of those commits holds. */
export async function committedAmong(checkout: string, paths: string[]): Promise<Set<string>> {
  return new Set((await committedBlobs(checkout, paths)).keys());
}

export interface KeptBack {
  path: string;
  /** What is sent in its place: HEAD's version, or nothing. */
  entry?: TreeEntry;
  why: 'vpn' | 'private-key';
}

/**
 * The files of `tree` that are a VPN config or hold a private key and are not
 * committed (§25.9): what is sent has HEAD's version of them, or none. `c`
 * reads the tree.
 */
export async function secretsKeptBack(c: GitCtx, checkout: string, head: string | null, tree: string): Promise<KeptBack[]> {
  const changed = (await diffTrees(c, head ?? EMPTY_TREE, tree)).filter((d) => d.b && /^100(644|755)$/.test(d.b.mode) && mayHoldSecret(d.path));
  const committed = await committedBlobs(checkout, changed.map((d) => d.path));
  const out: KeptBack[] = [];
  for (const d of changed) {
    if (committed.get(d.path)?.has(d.b!.sha)) continue;
    if (Number((await mgit(c, ['cat-file', '-s', d.b!.sha])).stdout.trim()) > MAX_ENV_FILE_BYTES) continue;
    const why = secretFile(d.path, await mgitBytes(c, ['cat-file', 'blob', d.b!.sha]));
    if (why) out.push({ path: d.path, ...(d.a ? { entry: { mode: d.a.mode, sha: d.a.sha, path: d.path } } : {}), why });
  }
  return out;
}

/** In the store: the paths the other side said it left out by its own copy rule, which this side may not share. */
const LEFT_OUT = 'left-out.json';

export function noteLeftOut(storePath: string, paths: string[] | undefined): void {
  const file = join(storePath, LEFT_OUT);
  if (paths?.length) writeFileSync(file, JSON.stringify(paths));
  else rmSync(file, { force: true });
}

function notedLeftOut(storePath: string): string[] {
  try {
    const raw = JSON.parse(readFileSync(join(storePath, LEFT_OUT), 'utf8')) as unknown;
    return Array.isArray(raw) ? raw.filter((p): p is string => typeof p === 'string') : [];
  } catch {
    return [];
  }
}

export interface EnvPaths {
  /** True for a path that stays out of the trees. */
  has(path: string): boolean;
  /** The ones left out that a file name does not show: the other side is told, so an apply does not delete its own. */
  named: string[];
}

/** `indexed`: every path in the index. */
export async function envPaths(checkout: string, storePath: string, indexed: string[]): Promise<EnvPaths> {
  const extra = new Set([...listedEnvFiles(checkout), ...notedLeftOut(storePath)].filter((p) => !unsafeTreePath(p)));
  const isEnv = (path: string) => isScrubName(path) || extra.has(path);
  const tracked = new Set(indexed.filter(isEnv));
  const byRule = [...extra].filter((p) => !isScrubName(p));
  const committed = await committedAmong(checkout, [...new Set([...tracked, ...byRule])]);
  const exists = (p: string) => {
    try {
      return !lstatSync(join(checkout, p)).isDirectory();
    } catch {
      return false;
    }
  };
  return {
    has: (path) => isEnv(path) && !(tracked.has(path) && committed.has(path)),
    named: byRule.filter((p) => !committed.has(p) && exists(p)).sort(),
  };
}
