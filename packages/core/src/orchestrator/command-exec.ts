/**
 * One attempt at a command automation: `/bin/sh -c` in its own process group,
 * stdout and stderr in one stream, capped, with a time limit.
 */
import { spawn } from 'node:child_process';

const HEAD_BYTES = 6_000;
const TAIL_BYTES = 2_000;
/** After a time limit's SIGTERM. */
const KILL_GRACE_MS = 5_000;
/** Wait for the output pipe once the command exited: a background child may hold it. */
const DRAIN_MS = 2_000;

/** Quiet means the whole output is one line starting with OK. */
export function isQuietOutput(output: string): boolean {
  return /^OK[^\r\n]*(\r?\n)?$/.test(output);
}

export interface AttemptResult {
  /** `exit<code>`, `timeout`, `signal` or `spawn`. */
  status: string;
  /** Exited 0 within its time. */
  ok: boolean;
  /** Exited 0 and printed one OK line. */
  quiet: boolean;
  output: string;
}

/** Signal the command and everything it started. */
export function killCommandTree(pid: number, signal: NodeJS.Signals = 'SIGKILL'): void {
  if (!Number.isInteger(pid) || pid <= 1) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // Already gone.
    }
  }
}

export function runCommandAttempt(opts: {
  command: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  /** Raw output as it arrives, up to the cap. */
  onOutput?: (chunk: Buffer) => void;
  onStart?: (pid: number) => void;
  /** Aborted to stop the command now. */
  signal?: AbortSignal;
  killGraceMs?: number;
  drainMs?: number;
}): Promise<AttemptResult> {
  return new Promise((resolve) => {
    let head = Buffer.alloc(0);
    let tail = Buffer.alloc(0);
    let total = 0;
    let timedOut = false;
    let done = false;
    let exit: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    const timers: ReturnType<typeof setTimeout>[] = [];

    const output = (): string => {
      const omitted = total - head.length - tail.length;
      if (omitted <= 0) return Buffer.concat([head, tail]).toString('utf8');
      return `${head.toString('utf8')}\n… ${omitted} bytes left out …\n${tail.toString('utf8')}`;
    };

    const finish = (status: string, text = output()): void => {
      if (done) return;
      done = true;
      for (const timer of timers) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', stop);
      const ok = status === 'exit0';
      resolve({ status, ok, quiet: ok && total <= head.length + tail.length && isQuietOutput(text), output: text });
    };

    const child = spawn('/bin/sh', ['-c', `exec 2>&1\n${opts.command}`], {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stop = (): void => {
      if (child.pid) killCommandTree(child.pid);
    };

    const take = (chunk: Buffer): void => {
      const room = HEAD_BYTES + TAIL_BYTES - total;
      if (room > 0) opts.onOutput?.(chunk.subarray(0, room));
      total += chunk.length;
      const toHead = Math.max(0, HEAD_BYTES - head.length);
      if (toHead) head = Buffer.concat([head, chunk.subarray(0, toHead)]);
      if (chunk.length > toHead) {
        tail = Buffer.concat([tail, chunk.subarray(toHead)]);
        if (tail.length > TAIL_BYTES) tail = Buffer.from(tail.subarray(tail.length - TAIL_BYTES));
      }
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);

    const statusOfExit = (): string => {
      if (timedOut) return 'timeout';
      return exit?.code != null ? `exit${exit.code}` : 'signal';
    };

    child.on('error', (err) => {
      if (exit) return;
      finish('spawn', `Could not start the command: ${err.message}`);
    });
    child.on('exit', (code, signal) => {
      exit = { code, signal };
      timers.push(
        setTimeout(() => {
          stop();
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(statusOfExit());
        }, opts.drainMs ?? DRAIN_MS),
      );
    });
    child.on('close', () => {
      if (exit) finish(statusOfExit());
    });

    timers.push(
      setTimeout(() => {
        timedOut = true;
        if (child.pid) killCommandTree(child.pid, 'SIGTERM');
        timers.push(setTimeout(stop, opts.killGraceMs ?? KILL_GRACE_MS));
      }, opts.timeoutMs),
    );
    opts.signal?.addEventListener('abort', stop, { once: true });
    if (child.pid) opts.onStart?.(child.pid);
    if (opts.signal?.aborted) stop();
  });
}
