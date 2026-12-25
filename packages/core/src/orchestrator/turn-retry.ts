import { crashContinueCountAfterRespawn } from '../agents/cursor-stream-cutoff.js';
import { fallbackTurnFailDetail, looksLikeInvalidAgentSession, looksLikeV8Oom, pushTurnStderr, shouldRetryCodexPluginIsolate, shouldRetryFailedAgentTurn, summarizeTurnStderr } from '../agents/error-detail.js';
import { clipAgentEventForPaint } from '../agents/message-parts.js';
import type { SpawnTurnHandle } from '../agents/spawn.js';
import type { AgentTurnInput } from '../agents/turn-input.js';
import { resolveGitDirsForLockRecovery } from '../git/run.js';
import { clearStaleIndexLocks } from '../git/stale-lock.js';
import { resumeNoteMessage, resumeNoteText } from '../mirror/resume-fallback.js';
import { isOrchestratorThread } from '../store/global-workspace.js';
import { appendMessage, updateThread } from '../store/thread-store.js';
import type { AgentEvent, MessagePart, OrchestratorEvent, Thread, TokenUsage } from '../types/thread.js';
import { pidStartedAt } from './agent-pid.js';
import { adoptStopFromDisk } from './stop-reason.js';
import type { ComposedTurn } from './turn-compose.js';

/**
 * The one retry of a turn that failed before it said anything: a stale resume
 * id, a dead runner, a V8 out-of-memory with a session, a Codex plugin that
 * kills the process. A failed resume also puts a note in the chat (§25.2 of
 * docs/system/self-hosted-cloud.md).
 */

/** What the retry needs from the orchestrator. */
export interface TurnRetryHost {
  /** Set in a checkout this process must not read: no git lock recovery there. */
  isolated: boolean;
  stoppedTurns: Set<string>;
  crashContinued: Map<string, number>;
  activeTurns: Pick<Map<string, SpawnTurnHandle>, 'set'>;
  processes: { set(key: string, process: { kind: 'agent'; pid: number | undefined; startedAt: string; kill: () => void }): unknown };
  requireThread(ref: string): Thread;
  emit(event: OrchestratorEvent): void;
  spawnTurn(thread: Thread, input: AgentTurnInput, onEvent: (event: AgentEvent) => void): Promise<SpawnTurnHandle>;
}

/** How a turn ended, as far as the retry reads and replaces it. */
export interface TurnEnd {
  assistantText: string;
  parts: MessagePart[];
  usage: TokenUsage | undefined;
  exitCode: number | null;
  /** The stderr tail's summary, or a fallback when the turn failed without one. */
  detail: string;
  lastStderr: string;
}

export interface TurnRetryInput {
  threadId: string;
  /** The checkout the turn ran in (git lock recovery). */
  worktreePath: string;
  composed: ComposedTurn;
  promptForAgent: string;
  stderrTail: string[];
  failed: TurnEnd;
}

/** The CLI's own line saying the session is not there, cut short, for the note. */
export function missingSessionLine(detail: string): string | null {
  const line = detail.split('\n').find((l) => looksLikeInvalidAgentSession(l));
  if (!line) return null;
  const text = line.replace(/^Error:\s*/, '').trim();
  // A long line (telemetry ahead of the message) is cut around the message, not at its start.
  const at = text.search(MISSING_SESSION_LINE);
  return (at > 40 ? text.slice(at - 40) : text).slice(0, 200) || null;
}

/** The two lines the CLIs print for an id they do not have (Claude, Codex), wherever they sit in the turn's stderr. */
const MISSING_SESSION_LINE = /no rollout found for thread|no conversation found/i;

/**
 * Retry a failed turn once, if its failure is one a second run can fix: run it
 * again (a fresh session seeded from the chat's history, or the same session
 * with Codex's plugins off) and return how that run ended. Null when the turn
 * is not retried. Never retries twice; a stop in progress is never retried.
 */
export async function retryFailedTurn(host: TurnRetryHost, input: TurnRetryInput): Promise<TurnEnd | null> {
  const { threadId, composed, promptForAgent, stderrTail } = input;
  const { assistantText, parts, detail } = input.failed;
  const { exitCode } = input.failed;
  const liveThread = host.requireThread(threadId);
  const isolateCodexPluginRetry =
    liveThread.agent === 'codex' &&
    shouldRetryCodexPluginIsolate(detail, {
      // Coordinators already pass toCodexUnattendedAppsArgs — a second
      // isolate exec keeps sessionId and burns the crash/OOM retry.
      alreadyIsolated:
        liveThread.isolateCodexPlugins === true ||
        isOrchestratorThread(liveThread),
    });
  if (isolateCodexPluginRetry) {
    updateThread(threadId, { isolateCodexPlugins: true });
  }
  // `detail` is the stderr summary, cut to its first 500 characters: Codex's telemetry lines ahead of the
  // real one can push it out (0.180.0), so the tail itself is searched for the CLI's own line as well.
  const hasSession = Boolean(host.requireThread(threadId).sessionId);
  const cliLine = stderrTail.find((l) => MISSING_SESSION_LINE.test(l));
  if (
    exitCode !== 0 &&
    !assistantText &&
    parts.length === 0 &&
    !adoptStopFromDisk(host.stoppedTurns, threadId) &&
    (isolateCodexPluginRetry || shouldRetryFailedAgentTurn(detail, { hasSession }) || (cliLine !== undefined && hasSession))
  ) {
    if (!isolateCodexPluginRetry) {
      updateThread(threadId, { sessionId: null });
    }
    // A dead git child (e.g. a commit killed mid-write by the same OOM/crash)
    // can leave index.lock behind, which blocks every further git command —
    // Sideboard's own actions and the user's own terminal git alike. We just
    // confirmed this turn's process is gone, so clear it now instead of
    // waiting on the generic staleness timeout in git/run.ts.
    if (!host.isolated) try {
      const gitDirs = await resolveGitDirsForLockRecovery(input.worktreePath);
      const clearedLocks = clearStaleIndexLocks(gitDirs, 2_000);
      if (clearedLocks.length > 0) {
        pushTurnStderr(stderrTail, 'Cleared a stale git lock left by the crashed agent process');
      }
    } catch {
      // Best-effort — a real git repo check will surface any remaining lock.
    }
    const sessionMissing = !isolateCodexPluginRetry && (cliLine !== undefined || looksLikeInvalidAgentSession(detail));
    const retryNote = isolateCodexPluginRetry
      ? 'Codex plugin/MCP failed — continuing without that vendor plugin (register its server under Settings → Connectors → MCP servers)'
      : sessionMissing
        ? 'Agent session missing — starting a fresh session'
        : looksLikeV8Oom(detail)
          ? 'Agent ran out of memory — starting a fresh session'
          : 'Agent runner crashed — restarting Node once';
    pushTurnStderr(stderrTail, retryNote);
    host.emit({
      type: 'turn_output',
      threadId,
      event: { type: 'stderr', data: retryNote },
    });
    const retryThread = host.requireThread(threadId);
    const respawnCount = crashContinueCountAfterRespawn(retryThread.agent, host.crashContinued.get(threadId) ?? 0);
    if (respawnCount != null) host.crashContinued.set(threadId, respawnCount);
    const retryPrefix = composed.retryPrefix(retryThread);
    const retryHandle = await host.spawnTurn(
      retryThread,
      {
        cachedPrefix: retryPrefix,
        prompt: promptForAgent,
        systemPrompt: composed.systemPrompt,
        isolateCodexPlugins:
          isolateCodexPluginRetry || retryThread.isolateCodexPlugins === true,
      },
      (event) => {
        const paint = clipAgentEventForPaint(event);
        host.emit({ type: 'turn_output', threadId, event: paint });
        if (event.type === 'session_id') {
          updateThread(threadId, { sessionId: event.data });
        }
        if (event.type === 'stderr' && typeof event.data === 'string') {
          pushTurnStderr(stderrTail, event.data);
        }
      },
    );
    host.activeTurns.set(threadId, retryHandle);
    // Only now, once the new session has started, so the note is never untrue; and after the seed (the chat's
    // history minus its last message, the person's), which a note appended before would have taken the place of.
    if (sessionMissing) appendMessage(threadId, resumeNoteMessage(resumeNoteText(missingSessionLine(cliLine ?? detail) ?? 'no such session')));
    composed.peerNotes?.deliver();
    if (typeof retryHandle.pid === 'number' && retryHandle.pid > 0) {
      updateThread(threadId, {
        agentPid: retryHandle.pid,
        agentPidStartedAt: pidStartedAt(retryHandle.pid),
      });
    }
    host.processes.set(`${threadId}:agent`, {
      kind: 'agent',
      pid: retryHandle.pid,
      startedAt: new Date().toISOString(),
      kill: retryHandle.kill,
    });
    if (adoptStopFromDisk(host.stoppedTurns, threadId)) {
      retryHandle.kill();
    }
    const retryResult = await retryHandle.done;
    adoptStopFromDisk(host.stoppedTurns, threadId); // a stop_chat during the retry
    if (retryResult.sessionId) {
      updateThread(threadId, { sessionId: retryResult.sessionId });
    }
    const retryExit = retryResult.exitCode;
    const retryText = retryResult.assistantText.trim();
    const lastStderr = summarizeTurnStderr(stderrTail);
    return {
      assistantText: retryText,
      parts: retryResult.parts,
      usage: retryResult.usage ?? undefined,
      exitCode: retryExit,
      lastStderr,
      detail: lastStderr || (retryExit !== 0 ? fallbackTurnFailDetail(retryText) : ''),
    };
  }
  return null;
}
