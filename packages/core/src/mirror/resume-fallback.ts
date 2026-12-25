import type { TurnCommand } from '../agents/types.js';
import { buildSessionSeed } from '../composer/context-compact.js';
import { RESUME_NOTE_PREFIX } from '../threads/injected-notices.js';
import type { ThreadMessage } from '../types/thread.js';
import type { MirrorHarness } from './session-files.js';

/**
 * A resume is not a promise either vendor makes (docs/system/self-hosted-cloud.md §25.2). When the CLI says
 * it has no such session, the turn runs again, once, as a new session
 * started from the chat's history, and the chat says so.
 *
 * Measured, on both versions of each CLI, resuming an id that is not there:
 * - Claude Code: exit 1; stderr `No conversation found with session ID: <id>`;
 *   stdout one `result` event with `is_error`, `errors: [<the same>]` and
 *   `startup_failure_reason: "resume_target_not_found"`; no `system` or
 *   `assistant` event before it.
 * - Codex: exit 1; stdout empty (no `thread.started`); stderr `Error:
 *   thread/resume: thread/resume failed: no rollout found for thread id <id>
 *   (code -32600)`.
 */

export interface TurnRun {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** Runs one turn's command to its end. Injected: the host's own runner, or a test's. */
export type TurnRunner = (turn: TurnCommand) => Promise<TurnRun>;

const jsonLines = (stdout: string): Array<Record<string, unknown>> =>
  stdout.split('\n').flatMap((line) => {
    try {
      const v: unknown = JSON.parse(line);
      return v && typeof v === 'object' ? [v as Record<string, unknown>] : [];
    } catch {
      return [];
    }
  });

/** Did the model get to say or do anything? A failure after that is the turn's, not the resume's. */
function startedTurn(harness: MirrorHarness, stdout: string): boolean {
  return jsonLines(stdout).some((e) => {
    const type = String(e.type ?? '');
    return harness === 'claude' ? type === 'assistant' || type === 'stream_event' || type === 'user' : type === 'turn.started' || type.startsWith('item.');
  });
}

const CLAUDE_MISSING = /No conversation found with session ID/i;
const CODEX_MISSING = /no rollout found for thread id|no saved session|session not found/i;

/**
 * The CLI's own message when this run failed because the session it was asked
 * to resume is not there, else null. A nonzero exit with that message and no
 * model output yet; any other failure is not this.
 */
export function resumeFailure(harness: MirrorHarness, run: TurnRun): string | null {
  if (run.exitCode === 0 || startedTurn(harness, run.stdout)) return null;
  const text = `${run.stderr}\n${jsonLines(run.stdout).flatMap((e) => (Array.isArray(e.errors) ? e.errors.map(String) : [])).join('\n')}`;
  const line = text.split('\n').find((l) => (harness === 'claude' ? CLAUDE_MISSING : CODEX_MISSING).test(l));
  return line?.replace(/^Error:\s*/, '').trim() ?? null;
}

/** The session a run is in: Claude's `system` init event, Codex's `thread.started`. */
export function sessionIdFromOutput(harness: MirrorHarness, stdout: string): string | null {
  for (const e of jsonLines(stdout)) {
    if (harness === 'claude' && typeof e.session_id === 'string') return e.session_id;
    if (harness === 'codex' && e.type === 'thread.started' && typeof e.thread_id === 'string') return e.thread_id;
  }
  return null;
}

export interface ResumeOutcome {
  run: TurnRun;
  /** The session the chat is in after this turn. */
  sessionId: string | null;
  /** True when the old session carried the turn. */
  resumed: boolean;
  /** What to tell the person, when the resume failed and the turn went on from the chat's history. */
  note: string | null;
}

/**
 * Run a turn that resumes `sessionId`; if the CLI has no such session, run it
 * again once with none and the chat's `history` as a seed. `buildTurn` is the
 * adapter's own (`isolatedClaudeTurn`, `isolatedCodexTurn`, the Mac's): it
 * gets the session to resume (null for the retry) and the seed to put ahead
 * of the prompt (only on the retry).
 */
export async function runWithResumeFallback(o: {
  harness: MirrorHarness;
  sessionId: string | null;
  /** The chat before this turn's own message. */
  history: ThreadMessage[];
  buildTurn: (launch: { sessionId: string | null; seed: string | null }) => TurnCommand;
  runner: TurnRunner;
}): Promise<ResumeOutcome> {
  const first = await o.runner(o.buildTurn({ sessionId: o.sessionId, seed: null }));
  const failure = o.sessionId ? resumeFailure(o.harness, first) : null;
  if (!failure) {
    return { run: first, sessionId: sessionIdFromOutput(o.harness, first.stdout) ?? o.sessionId, resumed: Boolean(o.sessionId), note: null };
  }
  const retry = await o.runner(o.buildTurn({ sessionId: null, seed: buildSessionSeed(o.history) }));
  return {
    run: retry,
    sessionId: sessionIdFromOutput(o.harness, retry.stdout),
    resumed: false,
    note: resumeNoteText(failure),
  };
}

/** What the chat says when a resume failed and a new session took the turn. `failure` is the CLI's own line. */
export const resumeNoteText = (failure: string): string => `${RESUME_NOTE_PREFIX}${failure}). It started a new session from the chat's history instead.`;

/** The note as a message in the chat, as Sideboard's other notices are. */
export const resumeNoteMessage = (note: string, now: Date = new Date()): ThreadMessage => ({ role: 'agent', text: note, ts: now.toISOString() });
