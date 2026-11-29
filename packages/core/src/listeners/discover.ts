import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';

/** Repo-owned listener scripts live beside skills under `.sideboard/listeners/`. */
export const LISTENERS_DIR = '.sideboard/listeners';

/** Entry script name inside each listener folder. */
export const LISTENER_RUN = 'run';

export interface DiscoveredListener {
  /** Folder name under `.sideboard/listeners/`. */
  id: string;
  /** Absolute path to the registered workspace / repo root. */
  repoPath: string;
  /** Display name for the workspace (Settings). */
  workspaceName: string;
  /** Absolute path to the `run` script. */
  scriptPath: string;
}

export type WorkspaceRow = { path: string; name: string };

/**
 * Scan registered repos for `.sideboard/listeners/<id>/run`.
 * Missing folders and non-files are skipped; id is the directory name.
 */
export function discoverRepoListeners(
  workspaces: WorkspaceRow[],
  opts?: {
    exists?: (path: string) => boolean;
    listDirs?: (path: string) => string[];
    isFile?: (path: string) => boolean;
  },
): DiscoveredListener[] {
  const exists = opts?.exists ?? existsSync;
  const isFile =
    opts?.isFile ??
    ((path: string) => {
      try {
        return statSync(path).isFile();
      } catch {
        return false;
      }
    });
  const listDirs =
    opts?.listDirs ??
    ((dir: string) => {
      try {
        return readdirSync(dir, { withFileTypes: true })
          .filter((row) => row.isDirectory())
          .map((row) => row.name);
      } catch {
        return [];
      }
    });
  const out: DiscoveredListener[] = [];
  const seen = new Set<string>();
  for (const ws of workspaces) {
    const repoPath = ws.path.trim();
    if (!repoPath || seen.has(repoPath)) continue;
    seen.add(repoPath);
    const root = join(repoPath, LISTENERS_DIR);
    if (!exists(root)) continue;
    for (const id of listDirs(root)) {
      const trimmed = id.trim();
      if (!trimmed || trimmed.startsWith('.')) continue;
      const scriptPath = join(root, trimmed, LISTENER_RUN);
      if (!exists(scriptPath) || !isFile(scriptPath)) continue;
      out.push({
        id: trimmed,
        repoPath,
        workspaceName: (ws.name || basename(repoPath)).trim() || basename(repoPath),
        scriptPath,
      });
    }
  }
  return out.sort((a, b) => {
    const byRepo = a.repoPath.localeCompare(b.repoPath);
    return byRepo !== 0 ? byRepo : a.id.localeCompare(b.id);
  });
}

/** Stable key for enable state and running processes. */
export function listenerKey(repoPath: string, id: string): string {
  return `${repoPath.replace(/\/+$/, '')}#${id.trim()}`;
}
