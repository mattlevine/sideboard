import { readThread, updateThread } from '../store/thread-store.js';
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

/** On a chat that comes back to the Mac stopped: the person, or the cloud host, stopped it there. */
export const CLOUD_STOP_NOTE = 'Stopped in your cloud';

/** Start of the reason when this Mac ends its own turn because its cloud continues, or led, the workspace. */
export const CUT_OFF_STOP_PREFIX = 'Cut off on this Mac: ';

/** Canned stop labels. A real failure note (context limit, and so on) is not one of these. */
export function isRoutineStopNote(err: string | null | undefined): boolean {
  const text = err?.trim() ?? '';
  return (
    text === 'Stopped' ||
    text === 'Stopped by the user' ||
    text === 'Stopped (queue cleared)' ||
    text === 'Stopped to send the next prompt' ||
    text === CLOUD_STOP_NOTE ||
    text.startsWith(CUT_OFF_STOP_PREFIX)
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

/** Start of the note a reclaim writes when it finds the agent process dead. Display text only. */
export const PROCESS_DIED_NOTE = 'Process died';

export type ThreadStop = NonNullable<Thread['stop']>;

function stopRecord(kind: ThreadStop['kind'], reason: string): ThreadStop {
  return { kind, reason, at: new Date().toISOString() };
}

/**
 * Another process stopped this turn: the Lead's `stop_chat` / `force_stop`
 * and the CLI run in MCP stdio, write `stopped` with a `stop` record, and
 * SIGTERM the agent pid the desktop owns. The owner must treat the kill as
 * that stop, not as a crash that turns the killed process's stderr into
 * lastError. Decided from the record, never from the note's text: crash
 * cleanup writes `kind: 'crash'` (`writeCrashStop`).
 */
export function stoppedByAnotherProcess(thread: Pick<Thread, 'status' | 'stop'> | null | undefined): boolean {
  return thread?.status === 'stopped' && thread.stop?.kind === 'stop';
}

/**
 * The turn owner's check: true when this turn is stopped, here (`stoppedTurns`)
 * or by another process, which it then adopts into `stoppedTurns` so the
 * unwind keeps the stop reason instead of the killed process's stderr.
 * Call it again after every await before a status write: a stop can land
 * during the retry or the Git refresh.
 */
export function adoptStopFromDisk(
  stoppedTurns: Set<string>,
  threadId: string,
  live?: Pick<Thread, 'status' | 'stop'> | null,
): boolean {
  if (stoppedTurns.has(threadId)) return true;
  if (!stoppedByAnotherProcess(live === undefined ? readThread(threadId) : live)) return false;
  stoppedTurns.add(threadId);
  return true;
}

/** Mark a thread stopped (an intentional stop) and keep the note across the later turn unwind. */
export function writeStoppedStatus(threadId: string, reason?: string | null): Thread | null {
  const latest = readThread(threadId);
  if (!latest || latest.status === 'archived') return latest;
  // A canned label (archive's own stop, a second Stop) does not replace a real reason still on record.
  const prior = latest.status === 'stopped' && latest.stop?.kind === 'stop' ? latest.stop : null;
  const keepPrior = prior && !isRoutineStopNote(prior.reason) && (!reason?.trim() || isRoutineStopNote(reason));
  const note = keepPrior ? prior.reason : reasonToKeepOnStop(latest.lastError, reason);
  const kept = prior?.reason === note ? prior : null;
  return updateThread(threadId, { status: 'stopped', lastError: note, stop: kept ?? stopRecord('stop', note) });
}

/** Cleanup found the agent process dead: `stopped`, marked as a crash so no owner reads it as a stop. */
export function writeCrashStop(threadId: string, note: string): Thread {
  return updateThread(threadId, { status: 'stopped', lastError: note, stop: stopRecord('crash', note) });
}

/**
 * lastError for an archived chat: an intentional stop's real reason (a
 * `stop_chat` note) stays, so History still says why it stopped. A canned
 * label ("Stopped (queue cleared)", which archive's own stop writes) does not.
 */
export function lastErrorOnArchive(thread: Pick<Thread, 'stop'> | null | undefined): string | null {
  const reason = thread?.stop?.kind === 'stop' ? thread.stop.reason.trim() : '';
  return reason && !isRoutineStopNote(reason) ? reason : null;
}
