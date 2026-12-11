import { spawn } from 'node:child_process';

export interface ReplayCheckResult {
  pass: boolean;
  /** null when the check was killed (timeout) or failed to start. */
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** Last lines of combined stdout + stderr, for the result file. */
  outputTail: string;
}

const TAIL_CHARS = 4000;

/**
 * Run a task's pass check in `cwd` with `/bin/sh -c`. Exit 0 = pass. On
 * timeout the whole process group is killed (a test runner's workers too).
 */
export function runReplayCheck(opts: {
  command: string;
  cwd: string;
  timeoutMs: number;
  env?: Record<string, string>;
}): Promise<ReplayCheckResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    let output = '';
    let timedOut = false;
    let settled = false;
    const append = (chunk: Buffer | string) => {
      output = (output + chunk.toString()).slice(-TAIL_CHARS * 2);
    };
    const done = (exitCode: number | null, extra?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (extra) append(extra);
      resolve({
        pass: !timedOut && exitCode === 0,
        exitCode: timedOut ? null : exitCode,
        timedOut,
        durationMs: Date.now() - started,
        outputTail: output.slice(-TAIL_CHARS),
      });
    };

    // Plain output: a check that greps a test runner's summary must not
    // meet color codes (a parent with FORCE_COLOR set them once).
    const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env, CI: '1', NO_COLOR: '1' };
    delete env.FORCE_COLOR;
    const child = spawn('/bin/sh', ['-c', opts.command], {
      cwd: opts.cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: true,
    });
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
    }, opts.timeoutMs);
    child.on('error', (err) => done(null, `\n[check failed to start: ${err.message}]`));
    child.on('close', (code) => done(code));
  });
}
