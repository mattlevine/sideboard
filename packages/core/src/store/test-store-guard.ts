/**
 * The second layer of test isolation (docs/system/safety.md). The first is
 * test-setup.ts, which gives every test file a throwaway HOME. A run that
 * skips it (an unlisted config, `--config`, a script of its own) would
 * otherwise read and write the person's real store, so under a test runner the
 * store only resolves inside the OS temp folder.
 */
import { realpathSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';

const runnerEnv = (): boolean =>
  Boolean(process.env.VITEST || process.env.NODE_TEST_CONTEXT || process.env.JEST_WORKER_ID);

// Read once at load too, so a test that clears the runner's variables stays guarded.
const loadedUnderTestRunner = runnerEnv();

/** `path` with symlinks resolved as far as it exists (macOS: /var is /private/var). */
function real(path: string): string {
  const full = resolve(path);
  try {
    return realpathSync(full);
  } catch {
    const parent = dirname(full);
    return parent === full ? full : join(real(parent), basename(full));
  }
}

const within = (root: string, path: string): boolean =>
  path === root || path.startsWith(root.endsWith(sep) ? root : root + sep);

/**
 * The person's own store folders, from the account record rather than HOME.
 * Refused even when TMPDIR is set to a folder that holds them.
 */
function accountStoreDirs(): string[] {
  let home: string;
  try {
    home = userInfo().homedir;
  } catch {
    return [];
  }
  return [
    ['sideboard'],
    ['.sideboard'],
    ['.sideboard-git-auth'],
    ['Library', 'Application Support', 'sideboard'],
    ['.local', 'share', 'sideboard'],
    ['AppData', 'Roaming', 'sideboard'],
  ].map((parts) => join(home, ...parts));
}

/**
 * Returns `dir`, a folder Sideboard is about to read or write. Throws instead
 * under a test runner when it is not a temp folder. Call it before touching it.
 */
export function guardStoreDir(dir: string): string {
  if (!loadedUnderTestRunner && !runnerEnv()) return dir;
  const target = real(dir);
  if (within(real(tmpdir()), target) && !accountStoreDirs().some((own) => within(real(own), target))) {
    return dir;
  }
  throw new Error(
    `Refusing to use ${dir} under a test runner: tests may only use a store inside ${tmpdir()}. ` +
      'This run skipped test isolation. Run tests with `pnpm test` or `npx vitest run` from this repo, ' +
      'so packages/core/src/test-setup.ts loads.',
  );
}
