import { lstatSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { listedEnvFiles } from '../cloud/env-files/listed.js';
import { isScrubName } from './env-scrub.js';
import { mgit, splitNul } from './git.js';
import { unsafeTreePath } from './safe-write.js';

/**
 * An env file that is not committed never goes into a snapshot: it travels on
 * its own path (docs/system/self-hosted-cloud.md §25.5, C4). A committed one is
 * a repository file, and goes with the repository.
 */

/** HEAD, and the other side of a stopped merge, rebase, cherry-pick or revert. */
const TIPS = ['HEAD', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD'];

/** Which of these paths one of those commits holds. */
export async function committedAmong(checkout: string, paths: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (paths.length === 0) return out;
  for (const tip of TIPS) {
    const r = await mgit({ gitDir: '' }, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', tip, '--', ...paths], { cwd: checkout, reject: false });
    if (r.exitCode === 0) for (const p of splitNul(r.stdout)) out.add(p);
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
