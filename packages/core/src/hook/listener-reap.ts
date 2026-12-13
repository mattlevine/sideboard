import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { parse, resolve, sep } from 'node:path';

/**
 * One guard for every stale-port reap (Dev Stop after restart, orphan sweep on
 * launch/quit, sticky-port reclaim, the kill backstop, the detached group kill).
 *
 * A port number alone says nothing about who owns it: once a Dev run exits,
 * the OS hands that ephemeral port to anything — Sideboard.app's own loopback
 * servers, a vitest worker, another checkout's Dev server. So a process is
 * signalled only when its cwd is inside the worktree being reclaimed. Unknown
 * cwd, Sideboard.app, and every other checkout are skipped and logged. With no
 * usable worktree path, nothing is killed.
 */

export type ListenerSkipReason = 'unknown-cwd' | 'sideboard-app' | 'other-checkout';

export interface ListenerProbe {
  /** Listening pids per port, for all `ports` at once (may include this process). */
  listListeners(ports: readonly number[]): Map<number, number[]>;
  /** Cwd per pid, for all `pids` at once. Missing = unknown. */
  cwdsOf(pids: readonly number[]): Map<number, string>;
  signal(pid: number, signal: NodeJS.Signals): void;
  log(message: string): void;
}

function lsof(args: string[]): string {
  try {
    return execFileSync('lsof', args, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 3_000,
    });
  } catch (err) {
    // lsof exits 1 when some selection matched nothing but still prints the rest.
    const out = (err as { stdout?: unknown }).stdout;
    return typeof out === 'string' ? out : '';
  }
}

/** `lsof -F pn` → pid to its `n` values, in order. */
export function parseLsofFields(raw: string): Map<number, string[]> {
  const out = new Map<number, string[]>();
  let pid: number | null = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith('p')) {
      const n = Number(line.slice(1));
      pid = Number.isInteger(n) && n > 0 ? n : null;
      if (pid != null && !out.has(pid)) out.set(pid, []);
    } else if (line.startsWith('n') && line.length > 1 && pid != null) {
      out.get(pid)!.push(line.slice(1));
    }
  }
  return out;
}

/** Cwd of a pid via lsof (`-d cwd`). Null when unknown / unavailable. */
export function listenerCwd(pid: number): string | null {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return systemListenerProbe.cwdsOf([pid]).get(pid) ?? null;
}

export function signalPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // already exited
  }
}

export const systemListenerProbe: ListenerProbe = {
  // One lsof for every port. No cwd lookup on Windows, so nothing is listed
  // there; run-script teardown on Windows is `taskkill /T` on the tree.
  listListeners: (ports) => {
    const byPort = new Map<number, number[]>();
    if (process.platform === 'win32' || ports.length === 0) return byPort;
    const raw = lsof(['-nP', `-iTCP:${ports.join(',')}`, '-sTCP:LISTEN', '-Fpn']);
    for (const [pid, names] of parseLsofFields(raw)) {
      for (const name of names) {
        const port = Number(/:(\d+)$/.exec(name)?.[1]);
        if (!ports.includes(port)) continue;
        const list = byPort.get(port) ?? [];
        if (!list.includes(pid)) list.push(pid);
        byPort.set(port, list);
      }
    }
    return byPort;
  },
  // One lsof for every pid.
  cwdsOf: (pids) => {
    const cwds = new Map<number, string>();
    if (pids.length === 0) return cwds;
    for (const [pid, names] of parseLsofFields(lsof(['-a', '-p', pids.join(','), '-d', 'cwd', '-Fpn']))) {
      if (names[0]) cwds.set(pid, names[0]);
    }
    return cwds;
  },
  signal: signalPid,
  log: (message) => console.warn(`[sideboard] port reap: ${message}`),
};

function realpathOrResolve(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** `cwd` (already resolved) is `wt` (already resolved) or inside it. */
function isUnderResolved(cwd: string, wt: string): boolean {
  return cwd === wt || cwd.startsWith(wt.endsWith(sep) ? wt : wt + sep);
}

/** True when `cwd` is `worktreePath` or inside it (realpath on both). */
export function isUnderWorktree(cwd: string, worktreePath: string): boolean {
  return isUnderResolved(realpathOrResolve(cwd), realpathOrResolve(worktreePath));
}

/**
 * A worktree path the guard can trust: not empty, not a filesystem root, and
 * not the home dir (everything would be "under" those). Resolved, or null.
 */
export function usableWorktreePath(worktreePath: string | null | undefined): string | null {
  const raw = worktreePath?.trim();
  if (!raw) return null;
  const wt = realpathOrResolve(raw);
  if (wt === parse(wt).root || wt === realpathOrResolve(homedir())) return null;
  return wt;
}

/** Why a cwd (already resolved) outside the worktree was left alone — for the log. */
function skipReason(cwd: string | null): ListenerSkipReason {
  if (!cwd) return 'unknown-cwd';
  return /(^|[\\/])Sideboard[^\\/]*\.app([\\/]|$)/i.test(cwd) ? 'sideboard-app' : 'other-checkout';
}

/** Kill or skip one process, given the resolved worktree from `usableWorktreePath`. */
export function classifyListener(
  cwd: string | null,
  resolvedWorktree: string,
): { kill: true } | { kill: false; reason: ListenerSkipReason } {
  const c = cwd ? realpathOrResolve(cwd) : null;
  if (c && isUnderResolved(c, resolvedWorktree)) return { kill: true };
  return { kill: false, reason: skipReason(c) };
}

/**
 * Signal processes listening on `ports` whose cwd is inside `worktreePath`.
 * Never this process or pid 1. Everything else is left alone and logged.
 * Two lsof calls total (ports, then cwds). Returns the pids signalled.
 */
export function reapWorktreeListeners(
  ports: readonly number[],
  worktreePath: string | null | undefined,
  signal: NodeJS.Signals = 'SIGTERM',
  probe: ListenerProbe = systemListenerProbe,
  selfPid: number = process.pid,
): number[] {
  const valid = [...new Set(ports.filter((p) => Number.isInteger(p) && p > 0 && p <= 65535))];
  if (valid.length === 0) return [];
  const wt = usableWorktreePath(worktreePath);
  if (!wt) {
    probe.log(
      `no usable worktree path (${JSON.stringify(worktreePath ?? null)}); left ports ${valid.join(', ')} alone`,
    );
    return [];
  }
  const portsByPid = new Map<number, number[]>();
  for (const [port, pids] of probe.listListeners(valid)) {
    for (const pid of pids) {
      if (!Number.isInteger(pid) || pid <= 1 || pid === selfPid) continue;
      portsByPid.set(pid, [...(portsByPid.get(pid) ?? []), port]);
    }
  }
  if (portsByPid.size === 0) return [];
  const cwds = probe.cwdsOf([...portsByPid.keys()]);
  const signalled: number[] = [];
  for (const [pid, pidPorts] of portsByPid) {
    const cwd = cwds.get(pid) ?? null;
    const verdict = classifyListener(cwd, wt);
    if (verdict.kill) {
      probe.signal(pid, signal);
      signalled.push(pid);
      continue;
    }
    probe.log(
      `skipped pid ${pid} on port ${pidPorts.join(', ')} (${verdict.reason}; cwd ${cwd ?? 'unknown'}; worktree ${wt})`,
    );
  }
  return signalled;
}
