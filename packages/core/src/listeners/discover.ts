import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { parseListenerBatch } from './batch.js';
import { parseListenerExpire } from './expire.js';
import { parseListenerSpend } from './spend.js';

/** Repo-owned listener scripts live beside skills under `.sideboard/listeners/`. */
export const LISTENERS_DIR = '.sideboard/listeners';

/** Entry script name inside each listener folder. */
export const LISTENER_RUN = 'run';

/** Agent-writable ISO until; host stops past this instant. */
export const LISTENER_EXPIRE = 'expire';

/** Agent-writable gate script; stdin = event line, exit 0 keeps. */
export const LISTENER_FILTER = 'filter';

/** Agent-writable USD cap (spendLimitUsd); host refuses wakes at/over spent. */
export const LISTENER_SPEND = 'spend';

/** Agent-writable window (`15m`, `1h`); host coalesces kept lines into one wake. */
export const LISTENER_BATCH = 'batch';

export interface DiscoveredListener {
  /** Folder name under `.sideboard/listeners/`. */
  id: string;
  /** Absolute path to the registered workspace / repo root. */
  repoPath: string;
  /** Display name for the workspace (Settings). */
  workspaceName: string;
  /** Absolute path to the `run` script. */
  scriptPath: string;
  /**
   * ISO-8601 instant after which the host stops the script and refuses wakes.
   * Null when no valid `expire` file is present (unbounded).
   */
  expiresAt: string | null;
  /**
   * Absolute path to sibling `filter` when present, else null.
   * Missing filter keeps every line (current behavior).
   */
  filterPath: string | null;
  /**
   * Positive USD cap on wakes this listener starts.
   * Null when no valid `spend` file is present (unlimited).
   */
  spendLimitUsd: number | null;
  /**
   * Window in ms for coalescing kept lines into one wake.
   * Null when no valid `batch` file is present (one wake per kept line).
   */
  batchWindowMs: number | null;
}

export type WorkspaceRow = { path: string; name: string };

/**
 * Scan registered repos for `.sideboard/listeners/<id>/run`.
 * Missing folders and non-files are skipped; id is the directory name.
 * Optional sibling `expire` (ISO until) is parsed into expiresAt.
 * Optional sibling `filter` path is surfaced as filterPath.
 * Optional sibling `spend` (spendLimitUsd) is parsed into spendLimitUsd.
 * Optional sibling `batch` (`15m`, `1h`) is parsed into batchWindowMs.
 */
export function discoverRepoListeners(
  workspaces: WorkspaceRow[],
  opts?: {
    exists?: (path: string) => boolean;
    listDirs?: (path: string) => string[];
    isFile?: (path: string) => boolean;
    readText?: (path: string) => string;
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
  const readText =
    opts?.readText ??
    ((path: string) => readFileSync(path, 'utf8'));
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
      const expirePath = join(root, trimmed, LISTENER_EXPIRE);
      let expiresAt: string | null = null;
      if (exists(expirePath) && isFile(expirePath)) {
        try {
          expiresAt = parseListenerExpire(readText(expirePath));
        } catch {
          expiresAt = null;
        }
      }
      const filterCandidate = join(root, trimmed, LISTENER_FILTER);
      const filterPath =
        exists(filterCandidate) && isFile(filterCandidate) ? filterCandidate : null;
      const spendPath = join(root, trimmed, LISTENER_SPEND);
      let spendLimitUsd: number | null = null;
      if (exists(spendPath) && isFile(spendPath)) {
        try {
          spendLimitUsd = parseListenerSpend(readText(spendPath));
        } catch {
          spendLimitUsd = null;
        }
      }
      const batchPath = join(root, trimmed, LISTENER_BATCH);
      let batchWindowMs: number | null = null;
      if (exists(batchPath) && isFile(batchPath)) {
        try {
          batchWindowMs = parseListenerBatch(readText(batchPath));
        } catch {
          batchWindowMs = null;
        }
      }
      out.push({
        id: trimmed,
        repoPath,
        workspaceName: (ws.name || basename(repoPath)).trim() || basename(repoPath),
        scriptPath,
        expiresAt,
        filterPath,
        spendLimitUsd,
        batchWindowMs,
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
