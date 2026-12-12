import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { parse, resolve, sep } from 'node:path';

/**
 * One guard for every stale-port reap (Dev Stop after restart, orphan sweep on
 * launch/quit, sticky-port reclaim, the kill backstop).
 *
 * A port number alone says nothing about who owns it: once a Dev run exits,
 * the OS hands that ephemeral port to anything — Sideboard.app's own loopback
 * servers, a vitest worker, another checkout's Dev server. So a listener is
 * signalled only when its cwd is inside the worktree being reclaimed. Unknown
 * cwd, Sideboard.app, and every other checkout are skipped and logged. With no
 * worktree path, nothing is killed.
 */

export type ListenerSkipReason =
  | 'no-worktree'
  | 'unknown-cwd'
  | 'sideboard-app'
  | 'other-checkout';

export type ListenerVerdict = { kill: true } | { kill: false; reason: ListenerSkipReason };

export interface ListenerProbe {
  /** Pids listening on TCP `port` (may include this process). */
  listPids(port: number): number[];
  /** Cwd of `pid`, or null when unknown. */
  cwdOf(pid: number): string | null;
  signal(pid: number, signal: NodeJS.Signals): void;
  log(message: string): void;
}

export interface ReapResult {
  signalled: { port: number; pid: number; cwd: string }[];
  skipped: { port: number | null; pid: number | null; cwd: string | null; reason: ListenerSkipReason }[];
}

/** Parse `lsof -ti` output, skipping this process (port reservations listen here). */
export function killableListenerPids(raw: string, selfPid = process.pid): number[] {
  const pids: number[] = [];
  for (const token of raw.trim().split(/\s+/)) {
    const pid = Number(token);
    if (!Number.isFinite(pid) || pid <= 0 || pid === selfPid) continue;
    pids.push(pid);
  }
  return pids;
}

/** Cwd of a pid via lsof (`-d cwd`). Null when unknown / unavailable. */
export function listenerCwd(pid: number): string | null {
  if (!Number.isFinite(pid) || pid <= 0) return null;
  try {
    const raw = execFileSync('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    });
    for (const line of raw.split('\n')) {
      if (line.startsWith('n') && line.length > 1) return line.slice(1);
    }
  } catch {
    // lsof missing, pid exited, or cwd not readable
  }
  return null;
}

function listUnixListenerPids(port: number): number[] {
  try {
    const raw = execFileSync('lsof', [`-tiTCP:${port}`, '-sTCP:LISTEN'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 2_000,
    });
    return killableListenerPids(raw, -1);
  } catch {
    return [];
  }
}

export const systemListenerProbe: ListenerProbe = {
  // No cwd lookup on Windows, so every listener there is "unknown cwd" and
  // skipped. Run-script teardown on Windows is `taskkill /T` on the tree.
  listPids: (port) => (process.platform === 'win32' ? [] : listUnixListenerPids(port)),
  cwdOf: (pid) => (process.platform === 'win32' ? null : listenerCwd(pid)),
  signal: (pid, signal) => {
    try {
      process.kill(pid, signal);
    } catch {
      // already exited
    }
  },
  log: (message) => console.warn(`[sideboard] port reap: ${message}`),
};

function realpathOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** True when `cwd` is `root` or inside it (realpath on both). */
export function isUnderWorktree(cwd: string, worktreePath: string): boolean {
  const wt = realpathOrResolve(worktreePath);
  const c = realpathOrResolve(cwd);
  return c === wt || c.startsWith(wt.endsWith(sep) ? wt : wt + sep);
}

/** Sideboard.app (or any packaged `.app` bundle) — never a Dev leftover. */
export function isSideboardAppCwd(cwd: string): boolean {
  const c = realpathOrResolve(cwd);
  return /(^|[\\/])Sideboard[^\\/]*\.app([\\/]|$)/i.test(c) || /\.app[\\/]Contents([\\/]|$)/.test(c);
}

/**
 * A worktree path the guard can trust: absolute, not a filesystem root, and
 * not the home dir (everything would be "under" those).
 */
export function usableWorktreePath(worktreePath: string | null | undefined): string | null {
  const raw = worktreePath?.trim();
  if (!raw) return null;
  const wt = realpathOrResolve(raw);
  if (wt === parse(wt).root) return null;
  if (wt === realpathOrResolve(homedir())) return null;
  return wt;
}

export function classifyListener(
  cwd: string | null,
  worktreePath: string | null | undefined,
): ListenerVerdict {
  const wt = usableWorktreePath(worktreePath);
  if (!wt) return { kill: false, reason: 'no-worktree' };
  if (!cwd) return { kill: false, reason: 'unknown-cwd' };
  if (isSideboardAppCwd(cwd)) return { kill: false, reason: 'sideboard-app' };
  if (isUnderWorktree(cwd, wt)) return { kill: true };
  return { kill: false, reason: 'other-checkout' };
}

/**
 * Signal listeners on `ports` whose cwd is inside `worktreePath`. Never this
 * process. Everything else is left alone and logged.
 */
export function reapWorktreeListeners(
  ports: readonly number[],
  worktreePath: string | null | undefined,
  signal: NodeJS.Signals = 'SIGTERM',
  probe: ListenerProbe = systemListenerProbe,
  selfPid: number = process.pid,
): ReapResult {
  const result: ReapResult = { signalled: [], skipped: [] };
  const valid = ports.filter((p) => Number.isInteger(p) && p > 0 && p <= 65535);
  if (valid.length === 0) return result;
  const wt = usableWorktreePath(worktreePath);
  if (!wt) {
    result.skipped.push({ port: null, pid: null, cwd: null, reason: 'no-worktree' });
    probe.log(
      `no usable worktree path (${JSON.stringify(worktreePath ?? null)}); left ports ${valid.join(', ')} alone`,
    );
    return result;
  }
  for (const port of valid) {
    let pids: number[];
    try {
      pids = probe.listPids(port);
    } catch {
      continue;
    }
    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid <= 1 || pid === selfPid) continue;
      let cwd: string | null;
      try {
        cwd = probe.cwdOf(pid);
      } catch {
        cwd = null;
      }
      const verdict = classifyListener(cwd, wt);
      if (verdict.kill) {
        probe.signal(pid, signal);
        result.signalled.push({ port, pid, cwd: cwd! });
        continue;
      }
      result.skipped.push({ port, pid, cwd, reason: verdict.reason });
      probe.log(
        `skipped pid ${pid} on port ${port} (${verdict.reason}; cwd ${cwd ?? 'unknown'}; worktree ${wt})`,
      );
    }
  }
  return result;
}
