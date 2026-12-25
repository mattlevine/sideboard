import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { hooksPathDirs, type Checkout } from './inspect.js';

/**
 * What this checkout's own hooks run, so the other side cannot change it (docs/system/self-hosted-cloud.md §25.1).
 *
 * **Best effort, not a guarantee.** It holds the hooks folder named by `core.hooksPath`, and every *file* that a hook
 * script (in `.git/hooks`, a symlinked one followed to its target), `.husky/`, or a hook manager's config
 * (lefthook, pre-commit) names: `./scripts/lint.sh`, `"$ROOT/scripts/check.sh"`, `"$(git rev-parse --show-toplevel)/x.sh"`,
 * `./gradlew`, `sh precommit`. Folders and globs are never held (a hook that says `cd packages/web` must not stop a
 * package's files arriving). A hook that runs `npm test`, `make` or the like runs repo code that nobody can list from
 * the hook's text, so a cloud that can edit the repo can still get code run on the next commit on this machine
 * through such hooks. The only complete answer is to hold the whole repo, which would stop the mirror working.
 */

const MANAGER_FILES = [
  ...['lefthook', '.lefthook', 'lefthook-local', '.lefthook-local'].flatMap((b) => ['yml', 'yaml', 'toml', 'json', 'jsonc'].map((e) => `${b}.${e}`)),
  '.pre-commit-config.yaml',
];

const PATHISH =
  /(?:\.{0,2}\/)?[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*(?:\/[A-Za-z0-9_.@+-]+)+|\.\/[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*|[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*\.(?:sh|bash|zsh|js|mjs|cjs|ts|py|rb|pl|ps1)\b/g;
/** `cd dir && ./name`, `cd dir; name.sh`. */
const CD_THEN = /\bcd\s+([A-Za-z0-9_@+.\/-]+)\s*(?:&&|;)\s*(\.\/[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*|[A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*\.(?:sh|bash|zsh|js|mjs|cjs|ts|py|rb|pl|ps1)\b)/g;
/** `sh precommit`, `bash -e scripts/x`, `source env`. */
const INTERPRETED = /\b(?:sh|bash|zsh|source)\s+(?:-[A-Za-z]+\s+)*["']?([A-Za-z0-9_@+-][A-Za-z0-9_.@+-]*(?:\/[A-Za-z0-9_.@+-]+)*)/g;

function listFiles(dir: string, depth: number): string[] {
  const out: string[] = [];
  try {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isFile() || e.isSymbolicLink()) out.push(full);
      else if (e.isDirectory() && depth > 0 && e.name !== 'node_modules') out.push(...listFiles(full, depth - 1));
    }
  } catch {
    /* no such folder */
  }
  return out;
}

/** Text with comments and the variable or command a path starts with taken off, so what is left is a path in the checkout. */
export function pathsIn(text: string): string[] {
  const clean = text
    .replace(/(^|\s)#.*$/gm, '$1')
    // `"$ROOT"/scripts/x` and `"$(git rev-parse --show-toplevel)"/scripts/x` are the same path once the quotes are off.
    .replace(/["']/g, '')
    .replace(/\$\{[^}]*\}\//g, '')
    .replace(/\$\([^)]*\)\//g, '')
    .replace(/\$[A-Za-z_][A-Za-z0-9_]*\//g, '');
  const out = new Set<string>();
  for (const m of clean.matchAll(PATHISH)) out.add(m[0]);
  for (const m of clean.matchAll(INTERPRETED)) if (m[1]) out.add(m[1]);
  // `cd scripts && ./check.sh`: the script is in the folder that was entered.
  for (const m of clean.matchAll(CD_THEN)) if (m[1] && m[2]) out.add(`${m[1].replace(/^\.\//, '').replace(/\/+$/, '')}/${m[2].replace(/^\.\//, '')}`);
  return [...out];
}

export async function hookGuardPaths(co: Checkout): Promise<string[]> {
  const dirs = await hooksPathDirs(co);
  const sources = [
    ...listFiles(join(co.commonDir, 'hooks'), 0).filter((f) => !f.endsWith('.sample')),
    ...dirs.flatMap((d) => listFiles(join(co.path, d), 2)),
    ...listFiles(join(co.path, '.husky'), 1),
    ...MANAGER_FILES.map((f) => join(co.path, f)),
  ].slice(0, 120);
  const referenced = new Set<string>();
  const inside = (abs: string): string | null => {
    const rel = relative(realpathSync(co.path), abs);
    return rel && !rel.startsWith('..') && !rel.startsWith('/') ? rel : null;
  };
  /** A file (or a link, and the file it leads to) in the checkout; never a folder. */
  const hold = (token: string): void => {
    const clean = token.replace(/^\.\//, '');
    if (!clean || clean.startsWith('..') || clean.startsWith('/')) return;
    const full = join(co.path, clean);
    try {
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        referenced.add(clean);
        const target = inside(realpathSync(full));
        if (target && lstatSync(join(co.path, target)).isFile()) referenced.add(target);
      } else if (st.isFile()) referenced.add(clean);
    } catch {
      /* not a file here */
    }
  };
  for (const file of sources) {
    let real = file;
    try {
      const st = lstatSync(file);
      if (st.isSymbolicLink()) {
        // A hook that is a link to a script in the checkout: the script is what runs.
        real = realpathSync(file);
        const rel = inside(real);
        if (rel) hold(rel);
      }
      const rst = lstatSync(real);
      if (!rst.isFile() || rst.size > 256 * 1024) continue;
      for (const token of pathsIn(readFileSync(real, 'utf8'))) {
        hold(token);
        if (referenced.size >= 500) break;
      }
    } catch {
      continue;
    }
  }
  return [...new Set([...dirs, ...referenced])];
}
