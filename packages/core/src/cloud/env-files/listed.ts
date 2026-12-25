import { posix } from 'node:path';
import { resolveFilesToCopy } from '../../hook/conductor.js';

/**
 * What the workspace's own copy rule names (`.worktreeinclude`, else
 * `files.copy`, else `file_include_globs`, else `.env*`), as written, `./`
 * removed. A path that climbs out stays as it is, to be refused by name.
 */
export function listedEnvFiles(checkout: string): string[] {
  try {
    return [...new Set(resolveFilesToCopy(checkout).map((p) => (p.startsWith('/') ? p : posix.normalize(p))))].filter((p) => p !== '.' && !p.endsWith('/'));
  } catch {
    // A settings file that cannot be read names nothing; files named `.env` still go.
    return [];
  }
}
