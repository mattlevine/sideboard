import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Pausing, resuming and ending a whole process tree (§25.3, F11). Claude and
 * Codex run commands in process groups of their own, so signalling a turn's
 * group leaves commands running: every descendant is found and signalled by
 * itself. A process is recorded with its start time and signalled only while
 * that still matches, so a reused pid is never touched.
 */

export type Proc = { pid: number; ppid: number; pgid: number; stat: string; started: string };
/** A process to follow. `started` null: take whatever holds the pid now. */
export type ProcRef = { pid: number; started: string | null };

export type ProcessOps = {
  list(): Proc[];
  /** False: refused, and the process is as it was. */
  signal(pid: number, signal: 'SIGSTOP' | 'SIGCONT' | 'SIGKILL'): boolean | void;
  command(pid: number): string;
};

export function parsePs(out: string): Proc[] {
  const rows: Proc[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), stat: m[4]!, started: m[5]! });
  }
  return rows;
}

const psOptions = { encoding: 'utf8' as const, timeout: 5000, maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'] };

export const systemProcessOps: ProcessOps = {
  list: () => parsePs(execFileSync('ps', ['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart='], psOptions)),
  signal: (pid, signal) => {
    try {
      process.kill(pid, signal);
      return true;
    } catch (err) {
      // ESRCH: gone since it was listed. Anything else left it running or stopped.
      return (err as NodeJS.ErrnoException).code === 'ESRCH';
    }
  },
  command: (pid) => {
    try {
      return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], psOptions).trim();
    } catch {
      return '';
    }
  },
};

/**
 * The live members of the trees under `refs`: each ref still alive, its
 * descendants, and every process in a group led by a member. A turn's root
 * leads its own group, so its group is followed even after it has exited.
 * `protect` (and anything under it only through it) is never a member.
 *
 * `recorded`: refs read back from a file, maybe long after. Only a process with
 * the recorded start time counts, and the group of one that is gone is left
 * alone, since its number may have been used again.
 */
export function treeOf(table: Proc[], refs: ProcRef[], protect: ReadonlySet<number> = new Set(), recorded = false): Proc[] {
  const byPid = new Map(table.map((p) => [p.pid, p]));
  const safe = (pid: number) => pid > 1 && !protect.has(pid);
  const members = new Set<number>();
  const groups = new Set<number>();
  for (const ref of refs) {
    if (!safe(ref.pid)) continue;
    const live = byPid.get(ref.pid);
    if (live && ref.started !== null && live.started !== ref.started) continue; // the pid is someone else's now
    if (recorded && (!live || ref.started === null)) continue;
    if (live) members.add(ref.pid);
    // A dead leader's group keeps its pid as its id, and nothing can take that pid while the group lives.
    if (!live || live.pgid === live.pid) groups.add(ref.pid);
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of table) {
      if (members.has(p.pid) || !safe(p.pid)) continue;
      if (!members.has(p.ppid) && !groups.has(p.pgid)) continue;
      members.add(p.pid);
      if (p.pgid === p.pid) groups.add(p.pid);
      grew = true;
    }
  }
  return table.filter((p) => members.has(p.pid) && !p.stat.startsWith('Z'));
}

const PASSES = 10;

/**
 * SIGSTOP the trees, looking again until no member is running: a process that
 * was forking when it was listed leaves a child the next pass stops. Returns
 * what this call and `earlier` ones stopped, which is what {@link resume} may
 * continue; a process someone else had stopped stays theirs.
 */
export function pause(ops: ProcessOps, refs: ProcRef[], protect: ReadonlySet<number> = new Set(), earlier: ProcRef[] = [], recorded = false): ProcRef[] {
  const stopped = new Map(earlier.map((r) => [r.pid, r]));
  for (let pass = 0; pass < PASSES; pass++) {
    const tree = treeOf(ops.list(), [...refs, ...stopped.values()], protect, recorded);
    const running = tree.filter((p) => !p.stat.startsWith('T'));
    for (const p of running) {
      ops.signal(p.pid, 'SIGSTOP');
      stopped.set(p.pid, { pid: p.pid, started: p.started });
    }
    if (running.length === 0) break;
  }
  return [...stopped.values()];
}

const stillThere = (table: Proc[], refs: ProcRef[]): ProcRef[] => {
  const byPid = new Map(table.map((p) => [p.pid, p.started]));
  return refs.filter((r) => byPid.has(r.pid) && (r.started === null || byPid.get(r.pid) === r.started));
};

/** SIGCONT what {@link pause} stopped, deepest first so a parent wakes to the children it left. */
export function resume(ops: ProcessOps, stopped: ProcRef[]): void {
  for (const r of stillThere(ops.list(), stopped).reverse()) ops.signal(r.pid, 'SIGCONT');
}

/**
 * SIGKILL the trees, stopped ones included: nothing runs again between the look
 * and the kill. Returns those that refused the signal and so are still there.
 * `recorded`: as for {@link treeOf}.
 */
export function kill(ops: ProcessOps, refs: ProcRef[], protect: ReadonlySet<number> = new Set(), recorded = false): ProcRef[] {
  const stopped = pause(ops, refs, protect, [], recorded);
  const all = new Map([...stopped, ...treeOf(ops.list(), [...refs, ...stopped], protect, recorded)].map((p) => [p.pid, { pid: p.pid, started: p.started }]));
  return stillThere(ops.list(), [...all.values()]).filter((r) => ops.signal(r.pid, 'SIGKILL') === false);
}

/**
 * Sideboard's detached jobs in a worktree that are still going
 * (`scripts/detached-job.cjs`): each records its group leader's pid. A job file
 * carries no start time, so the pid counts only while it is still a job's.
 */
export function detachedJobRefs(ops: ProcessOps, worktree: string): ProcRef[] {
  const refs: ProcRef[] = [];
  for (const root of [join(worktree, '.context', '.sideboard', 'detached-jobs'), join(worktree, '.sideboard', 'detached-jobs')]) {
    if (!existsSync(root)) continue;
    for (const id of readdirSync(root)) {
      const dir = join(root, id);
      if (existsSync(join(dir, 'exit'))) continue;
      let pid = 0;
      try {
        pid = Number.parseInt(readFileSync(join(dir, 'pid'), 'utf8').trim(), 10);
      } catch {
        continue;
      }
      if (Number.isSafeInteger(pid) && pid > 1 && ops.command(pid).includes('detached-job')) refs.push({ pid, started: null });
    }
  }
  return refs;
}
