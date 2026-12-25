import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';

export type AgentProcess = {
  stdout: Readable;
  stderr: Readable;
  exit: Promise<number | null>;
  kill(signal?: NodeJS.Signals): void;
  /** `duplex` only: its stdin stays open. */
  write?(text: string): void;
  endInput?(): void;
};

/** `duplex`: stdin stays open for the process's permission channel (claude-control.ts), after any `stdin`. */
export type AgentSpawnSpec = { argv: string[]; env: Record<string, string>; cwd: string; stdin?: string; duplex?: boolean };

/** How the host starts processes as uid `agent`. The image uses sudo to a fixed helper; tests spawn directly. */
export interface AgentSpawner {
  spawn(spec: AgentSpawnSpec): AgentProcess;
  /** End every process of uid `agent` (revoke, Lock, budget stop). */
  killAll(): Promise<void>;
}

/** As on the Mac: a harness that ignores SIGTERM is killed this long after it. */
export const KILL_ESCALATE_MS = 5_000;

/** The open input of a `duplex` process. */
export function inputOf(stdin: Writable): Required<Pick<AgentProcess, 'write' | 'endInput'>> {
  return {
    write: (text) => void (stdin.writableEnded || stdin.write(text)),
    endInput: () => void (stdin.writableEnded || stdin.end()),
  };
}

/** Spawn as the current user. Tests, and local development of the workspace host. */
export class DirectSpawner implements AgentSpawner {
  private readonly live = new Set<ChildProcess>();

  spawn(spec: AgentSpawnSpec): AgentProcess {
    const piped = spec.stdin != null || spec.duplex === true;
    const child = spawn(spec.argv[0]!, spec.argv.slice(1), { cwd: spec.cwd, env: spec.env, stdio: [piped ? 'pipe' : 'ignore', 'pipe', 'pipe'], detached: true });
    if (piped) {
      child.stdin!.on('error', () => {});
      if (spec.duplex) child.stdin!.write(spec.stdin ?? '');
      else child.stdin!.end(spec.stdin);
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
      ...(spec.duplex ? inputOf(child.stdin!) : {}),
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
