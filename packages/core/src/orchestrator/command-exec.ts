/**
 * One attempt at a command automation: the program run without a shell, in its
 * own process group, with standard output and error written by the command
 * itself into one file, so nothing is lost if Sideboard stops.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, closeSync, openSync, readFileSync, statSync } from 'node:fs';
import { splitCommand } from '../store/command-argv.js';
import { PRIVATE_FILE_MODE } from '../store/private-file.js';

/** A command that prints more than this is stopped. */
export const OUTPUT_LIMIT_BYTES = 10 * 1024 * 1024;
/** After a time limit's SIGTERM. */
const KILL_GRACE_MS = 5_000;
const SIZE_CHECK_MS = 500;

/** Quiet means the whole output is one line: `OK`, or one starting `OK `. */
export function isQuietOutput(output: string): boolean {
  return /^OK( [^\r\n]*)?(\r?\n)?$/.test(output);
}

export interface AttemptResult {
  /** `exit<code>`, `timeout`, `overflow`, `signal` or `spawn`. */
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
  /** Receives the output as it is printed. */
  outFile: string;
  onStart?: (pid: number) => void;
  /** Aborted to stop the command now. */
  signal?: AbortSignal;
  killGraceMs?: number;
  limitBytes?: number;
  /** Run as this user (a cloud automation's machine, where the runner is root). */
  uid?: number;
  gid?: number;
}): Promise<AttemptResult> {
  const limit = opts.limitBytes ?? OUTPUT_LIMIT_BYTES;
  return new Promise((resolve) => {
    let stopped: 'timeout' | 'overflow' | null = null;
    let done = false;
    let child: ChildProcess | null = null;
    const timers: ReturnType<typeof setTimeout>[] = [];
    let sizeCheck: ReturnType<typeof setInterval> | null = null;

    const stop = (): void => {
      if (child?.pid) killCommandTree(child.pid);
    };
    const finish = (status: string): void => {
      if (done) return;
      done = true;
      for (const timer of timers) clearTimeout(timer);
      if (sizeCheck) clearInterval(sizeCheck);
      opts.signal?.removeEventListener('abort', stop);
      let output = '';
      try {
        output = readFileSync(opts.outFile).subarray(0, limit).toString('utf8');
      } catch {
        // Deleted mid-run.
      }
      const ok = status === 'exit0';
      resolve({ status, ok, quiet: ok && isQuietOutput(output), output });
    };
    const fail = (err: unknown): void => {
      try {
        appendFileSync(opts.outFile, `Could not start the command: ${err instanceof Error ? err.message : String(err)}`);
      } catch {
        // The status says it.
      }
      finish('spawn');
    };

    try {
      const [program, ...args] = splitCommand(opts.command);
      const fd = openSync(opts.outFile, 'a', PRIVATE_FILE_MODE);
      try {
        child = spawn(program!, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['ignore', fd, fd], uid: opts.uid, gid: opts.gid });
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      fail(err);
      return;
    }

    let exited = false;
    child.on('error', (err) => {
      if (!exited) fail(err);
    });
    child.on('exit', (code, signal) => {
      exited = true;
      // Anything it left running in its group would keep writing.
      try {
        if (child?.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Nothing left.
      }
      finish(stopped ?? (code != null ? `exit${code}` : signal ? 'signal' : 'exit1'));
    });

    timers.push(
      setTimeout(() => {
        stopped = 'timeout';
        if (child?.pid) killCommandTree(child.pid, 'SIGTERM');
        timers.push(setTimeout(stop, opts.killGraceMs ?? KILL_GRACE_MS));
      }, opts.timeoutMs),
    );
    sizeCheck = setInterval(() => {
      try {
        if (statSync(opts.outFile).size > limit) {
          stopped = 'overflow';
          stop();
        }
      } catch {
        // Deleted mid-run.
      }
    }, SIZE_CHECK_MS);
    opts.signal?.addEventListener('abort', stop, { once: true });
    if (child.pid) opts.onStart?.(child.pid);
    if (opts.signal?.aborted) stop();
  });
}
