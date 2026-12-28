/**
 * How one run goes: copy the state files, up to two attempts, put state back
 * after a crash. No desktop imports, so a cloud host can run the same code.
 */
import { redactKeys, type Secret } from '../store/command-keys.js';
import type { AttemptResult, runCommandAttempt } from './command-exec.js';
import { addOutboxNote, openAttempt } from './command-outbox.js';
import { holdState, restoreState } from './command-state.js';

/** How one attempt ended, as history keeps it. A loud attempt's output is in the kept output. */
export interface CommandAttemptRecord {
  status: string;
  /** The line a quiet attempt printed. */
  output?: string;
}

export interface CommandRunSpec {
  id: string;
  command: string;
  cwd: string;
  stateFiles: readonly string[];
  timeoutMinutes: number;
  env: NodeJS.ProcessEnv;
  /** Values to keep out of anything printed. */
  secrets: readonly Secret[];
}

export interface CommandRunOutcome {
  attempts: CommandAttemptRecord[];
  /** The last attempt, or null when none ran. */
  last: AttemptResult | null;
  stateError: string | null;
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** Restore without stopping the run: the copy is kept when this fails. */
export function tryRestore(id: string): string | null {
  try {
    restoreState(id);
    return null;
  } catch (err) {
    return message(err);
  }
}

export function describeFailure(result: AttemptResult, timeoutMinutes: number): string {
  if (result.status === 'timeout') return `ran past its ${timeoutMinutes} minute limit`;
  if (result.status === 'overflow') return 'printed too much and was stopped';
  if (result.status === 'signal') return 'was stopped by a signal';
  if (result.status === 'spawn') return 'did not start';
  return `exited ${result.status.replace(/^exit/, '')}`;
}

/**
 * Attempts write to the outbox; the caller delivers it. Throws, without
 * running, when a state file cannot be copied.
 */
export async function runCommandAttempts(
  spec: CommandRunSpec,
  stamp: number,
  opts: {
    signal: AbortSignal;
    attempt: typeof runCommandAttempt;
    onStart: (pid: number) => void;
  },
): Promise<CommandRunOutcome> {
  // A copy left by a run that was never reported goes back before a new one is taken.
  try {
    restoreState(spec.id);
    holdState(spec.id, spec.stateFiles);
  } catch (err) {
    throw new Error(`${message(err)} The command was not run.`);
  }
  const out: CommandRunOutcome = { attempts: [], last: null, stateError: null };
  let printed = false;
  for (let attempt = 1; attempt <= 2 && !opts.signal.aborted; attempt += 1) {
    const file = openAttempt(spec.id, stamp, attempt);
    const result = await opts.attempt({
      command: spec.command,
      cwd: spec.cwd,
      env: spec.env,
      timeoutMs: spec.timeoutMinutes * 60_000,
      outFile: file.file,
      onStart: opts.onStart,
      signal: opts.signal,
    });
    out.last = result;
    // On quit the file stays as cut off, for the next launch to send.
    if (opts.signal.aborted) return out;
    const output = redactKeys(result.output, spec.secrets);
    file.finish(result.status, output, result.quiet);
    out.attempts.push({ status: result.status, ...(result.quiet ? { output: output.trimEnd().slice(0, 500) } : {}) });
    printed ||= !result.quiet && output.length > 0;
    if (result.ok) break;
    // A crash must not leave anything marked as seen.
    out.stateError = tryRestore(spec.id);
  }
  const { last } = out;
  if (opts.signal.aborted || !last || printed) return out;
  if (!last.ok) {
    addOutboxNote(spec.id, stamp, `The script did not finish: it ${describeFailure(last, spec.timeoutMinutes)} and printed nothing.`);
  } else if (!last.quiet) {
    addOutboxNote(spec.id, stamp, 'The script finished but printed nothing, not even OK.');
  }
  return out;
}
