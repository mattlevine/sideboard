import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';

export type AgentProcess = { stdout: Readable; stderr: Readable; exit: Promise<number | null>; kill(signal?: NodeJS.Signals): void };

export type AgentSpawnSpec = { argv: string[]; env: Record<string, string>; cwd: string; stdin?: string };

/** How the host starts processes as uid `agent`. The image uses sudo to a fixed helper; tests spawn directly. */
export interface AgentSpawner {
  spawn(spec: AgentSpawnSpec): AgentProcess;
  /** End every process of uid `agent` (revoke, Lock, budget stop). */
  killAll(): Promise<void>;
}

/** As on the Mac: a harness that ignores SIGTERM is killed this long after it. */
export const KILL_ESCALATE_MS = 5_000;

/** Spawn as the current user. Tests, and local development of the workspace host. */
export class DirectSpawner implements AgentSpawner {
  private readonly live = new Set<ChildProcess>();

  spawn(spec: AgentSpawnSpec): AgentProcess {
    const child = spawn(spec.argv[0]!, spec.argv.slice(1), { cwd: spec.cwd, env: spec.env, stdio: [spec.stdin != null ? 'pipe' : 'ignore', 'pipe', 'pipe'], detached: true });
    if (spec.stdin != null) {
      child.stdin!.on('error', () => {});
      child.stdin!.end(spec.stdin);
    }
    this.live.add(child);
    const exit = new Promise<number | null>((resolve) => {
      child.once('exit', (code, signal) => {
        this.live.delete(child);
        resolve(signal ? null : code);
      });
      child.once('error', () => {
        this.live.delete(child);
        resolve(127);
      });
    });
    const signalGroup = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        child.kill(signal);
      }
    };
    return {
      stdout: child.stdout!,
      stderr: child.stderr!,
      exit,
      kill: (signal = 'SIGTERM') => {
        signalGroup(signal);
        if (signal !== 'SIGTERM') return;
        const timer = setTimeout(() => this.live.has(child) && signalGroup('SIGKILL'), KILL_ESCALATE_MS);
        timer.unref?.();
        child.once('exit', () => clearTimeout(timer));
      },
    };
  }

  async killAll(): Promise<void> {
    for (const child of this.live) {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }
  }
}
