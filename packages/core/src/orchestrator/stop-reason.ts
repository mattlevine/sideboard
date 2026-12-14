import { readThread, setStatus } from '../store/thread-store.js';
import type { OrchestratorEvent, Thread } from '../types/thread.js';

/** Cap so a stop note stays a label, not a transcript. */
const STOP_REASON_MAX = 500;

/**
 * Why a turn was stopped. An explicit note wins. Otherwise the stop kind
 * is the record: Send now, the desktop Stop button, or a force-stop that
 * clears the queue.
 */
export function resolveStopReason(opts?: {
  clearQueue?: boolean;
  continueQueue?: boolean;
  reason?: string | null;
}): string {
  const explicit = opts?.reason?.trim();
  if (explicit) return explicit.slice(0, STOP_REASON_MAX);
  if (opts?.continueQueue) return 'Stopped to send the next prompt';
  if (opts?.clearQueue === false) return 'Stopped by the user';
  return 'Stopped (queue cleared)';
}

/** Canned stop labels. A real failure note (context limit, and so on) is not one of these. */
export function isRoutineStopNote(err: string | null | undefined): boolean {
  const text = err?.trim() ?? '';
  return (
    text === 'Stopped' ||
    text === 'Stopped by the user' ||
    text === 'Stopped (queue cleared)' ||
    text === 'Stopped to send the next prompt'
  );
}

/**
 * Keep a stop note across the turn unwind. A later status write with no
 * new reason must not wipe the one `stop()` just stored.
 */
export function reasonToKeepOnStop(
  existing: string | null | undefined,
  incoming?: string | null,
): string {
  const next = incoming?.trim();
  if (next) return next.slice(0, STOP_REASON_MAX);
  const prior = existing?.trim();
  if (prior) return prior.slice(0, STOP_REASON_MAX);
  return 'Stopped';
}

/**
 * A user stop is not a finish. `routineStop` keeps phone and desktop alerts
 * quiet, including when a new message killed the turn (often a non-zero exit).
 */
export function turnFinishedEvent(
  threadId: string,
  exitCode: number | null,
  userStopped: boolean,
  lastError?: string | null,
): Extract<OrchestratorEvent, { type: 'turn_finished' }> {
  const note = lastError?.trim() ?? '';
  const routineStop = userStopped && (note.length === 0 || isRoutineStopNote(note));
  return {
    type: 'turn_finished',
    threadId,
    exitCode,
    ...(routineStop ? { routineStop: true } : {}),
  };
}

/**
 * Another process stopped this turn: the Lead's `stop_chat` / `force_stop`
 * and the CLI run in MCP stdio, write `stopped` with the reason, and SIGTERM
 * the agent pid the desktop owns. The owner must treat the kill as that stop,
 * not as a crash that turns the killed process's stderr into lastError. A
 * reclaim note ("Process died …") is a crash seen from outside, not a stop.
 */
/** Start of the note a reclaim writes when it finds the agent process dead: a crash, not a stop. */
export const PROCESS_DIED_NOTE = 'Process died';

export function stoppedByAnotherProcess(thread: Pick<Thread, 'status' | 'lastError'> | null | undefined): boolean {
  if (thread?.status !== 'stopped') return false;
  return !(thread.lastError?.trim() ?? '').startsWith(PROCESS_DIED_NOTE);
}

/**
 * The turn owner's check: true when this turn is stopped, here (`stoppedTurns`)
 * or by another process, which it then adopts into `stoppedTurns` so the
 * unwind keeps the stop reason instead of the killed process's stderr.
 */
export function adoptStopFromDisk(
  stoppedTurns: Set<string>,
  threadId: string,
  live?: Pick<Thread, 'status' | 'lastError'> | null,
): boolean {
  if (stoppedTurns.has(threadId)) return true;
  if (!stoppedByAnotherProcess(live === undefined ? readThread(threadId) : live)) return false;
  stoppedTurns.add(threadId);
  return true;
}

/** Mark a thread stopped and keep the note across the later turn unwind. */
export function writeStoppedStatus(threadId: string, reason?: string | null): Thread | null {
  const latest = readThread(threadId);
  if (!latest || latest.status === 'archived') return latest;
  return setStatus(threadId, 'stopped', reasonToKeepOnStop(latest.lastError, reason));
}
