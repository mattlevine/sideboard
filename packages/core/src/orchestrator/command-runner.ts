/**
 * Runs command automations: on their own clock, in the desktop app only, with
 * no model. A run that crashes or times out is retried once; whatever either
 * attempt printed, other than one OK line, goes to the named chat. There is no
 * back-off: a check keeps its own interval however often it fails.
 */
import { updateAdvancedSettings, caffeinateWhileSchedulesEnabled } from '../store/app-settings.js';
import {
  claimCommandRun,
  deleteCommandDefinition,
  getCommandAutomation,
  listCommandAutomations,
  noteCommandChild,
  recordCommandRun,
  saveCommandDefinition,
  type CommandAutomation,
  type CommandRunClaim,
} from '../store/command-automations.js';
import {
  checkCommandDraft,
  commandSealMatches,
  hasCommandSealKey,
  type CommandDefinition,
  type CommandDraft,
} from '../store/command-definition.js';
import { isThisProcessDesktopHost } from '../store/desktop-host.js';
import { savedEnvKeysFor } from '../store/env-scope.js';
import { findThreadByRef } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { isPidAlive, isSameAgentProcess, pidStartedAt } from './agent-pid.js';
import { commandEnv } from './command-env.js';
import { killCommandTree, runCommandAttempt, type AttemptResult } from './command-exec.js';
import {
  addOutboxNote,
  openAttempt,
  outboxMessage,
  readOutbox,
  removeOutbox,
  removeOutboxEntries,
} from './command-outbox.js';

export const COMMAND_INTERRUPTED_ERROR = 'Sideboard quit or stalled while this command was running.';
export const COMMAND_CHANGED_ERROR =
  'Changed outside Sideboard. Open it and save it to approve it again.';
export const COMMAND_TARGET_GONE_ERROR = 'The chat it reports to is archived or gone.';

const SET_TIMEOUT_MAX = 2_147_483_647;
const MIN_ARM_DELAY_MS = 1_000;
const FOREIGN_CLAIM_RECHECK_MS = 60_000;

export interface CommandRunDeps {
  findThread: (id: string) => Thread | null;
  /** Queue the output in the chat, behind any turn it is running. */
  send: (threadId: string, message: string) => Promise<unknown>;
  env: (thread: Thread, cwd: string, envKeys: readonly string[]) => Promise<NodeJS.ProcessEnv>;
  attempt: typeof runCommandAttempt;
}

const defaultDeps: CommandRunDeps = {
  findThread: (id) => findThreadByRef(id),
  send: async (threadId, message) => {
    const { getOrchestrator } = await import('./orchestrator.js');
    return getOrchestrator().send(threadId, message, { followUp: 'queue', attachments: [] });
  },
  env: commandEnv,
  attempt: runCommandAttempt,
};

let deps = defaultDeps;
const running = new Map<string, AbortController>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
let rearmTimer: ReturnType<typeof setTimeout> | null = null;

/** Test injection. */
export function setCommandRunHooks(next: Partial<CommandRunDeps> | null): void {
  deps = { ...defaultDeps, ...next };
}

export function isCommandRunning(id: string): boolean {
  return running.has(id);
}

/** Why this automation cannot run or report right now; null when it can. */
export function commandBlocked(row: CommandAutomation): string | null {
  if (hasCommandSealKey() && !commandSealMatches(row)) return COMMAND_CHANGED_ERROR;
  const thread = deps.findThread(row.threadId);
  if (!thread || thread.status === 'archived') return COMMAND_TARGET_GONE_ERROR;
  return null;
}

/** What the person is asked to confirm, and what is then sealed. */
export interface PreparedCommand {
  definition: CommandDefinition;
  envKeys: string[];
  chat: Thread;
}

export function prepareCommandAutomation(draft: CommandDraft): PreparedCommand {
  const definition = checkCommandDraft(draft);
  const chat = deps.findThread(definition.threadId);
  if (!chat || chat.status === 'archived') throw new Error(COMMAND_TARGET_GONE_ERROR);
  return {
    definition: { ...definition, threadId: chat.id },
    envKeys: savedEnvKeysFor(chat.repoPath || chat.worktreePath),
    chat,
  };
}

/** Save what the person confirmed. Desktop only: it needs the seal key. */
export function commitCommandAutomation(prepared: PreparedCommand, id?: string | null): CommandAutomation {
  const row = saveCommandDefinition(prepared.definition, prepared.envKeys, id);
  if (row.enabled && !caffeinateWhileSchedulesEnabled()) {
    updateAdvancedSettings({ caffeinateWhileSchedules: true });
  }
  armCommandAutomations();
  return row;
}

export function deleteCommandAutomation(id: string): void {
  deleteCommandDefinition(id);
  running.get(id)?.abort('deleted');
  clearTimer(id);
  removeOutbox(id);
}

/** Send everything waiting in the outbox. Kept there when the chat cannot take it. */
async function deliver(row: CommandAutomation): Promise<{ sentTo: string | null; error: string | null }> {
  const entries = readOutbox(row.id);
  const message = outboxMessage(row.name, entries);
  if (!message) {
    removeOutboxEntries(entries);
    return { sentTo: null, error: null };
  }
  try {
    const blocked = commandBlocked(row);
    if (blocked) throw new Error(blocked);
    await deps.send(row.threadId, message);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return { sentTo: null, error: `The output is waiting to be sent: ${detail}` };
  }
  removeOutboxEntries(entries);
  return { sentTo: row.threadId, error: null };
}

function describeFailure(result: AttemptResult, row: CommandAutomation): string {
  if (result.status === 'timeout') return `ran past its ${row.timeoutMinutes} minute limit`;
  if (result.status === 'signal') return 'was stopped by a signal';
  if (result.status === 'spawn') return 'did not start';
  return `exited ${result.status.replace(/^exit/, '')}`;
}

/** Up to two attempts, then the send. Null when stopped by quit or delete. */
async function runAttempts(
  row: CommandAutomation,
  startedAt: Date,
  signal: AbortSignal,
): Promise<{ sentTo: string | null; error: string | null } | null> {
  const blocked = commandBlocked(row);
  // Never run what cannot report: a script may mark what it saw as handled.
  if (blocked) return { sentTo: null, error: `${blocked} The command was not run.` };
  const env = await deps.env(deps.findThread(row.threadId)!, row.cwd, row.envKeys);
  const stamp = startedAt.getTime();
  let last: AttemptResult | null = null;
  let printed = false;
  for (let attempt = 1; attempt <= 2 && !signal.aborted; attempt += 1) {
    const file = openAttempt(row.id, stamp, attempt);
    last = await deps.attempt({
      command: row.command,
      cwd: row.cwd,
      env,
      timeoutMs: row.timeoutMinutes * 60_000,
      onOutput: (chunk) => file.append(chunk),
      onStart: (pid) => noteCommandChild(row.id, { pid, startedAt: pidStartedAt(pid) }),
      signal,
    });
    // On quit the file stays as cut off, for the next launch to send.
    if (signal.aborted) break;
    file.finish(last.status, last.output, last.quiet);
    printed ||= !last.quiet && last.output.length > 0;
    if (last.ok) break;
  }
  if (signal.aborted || !last) return null;
  if (!printed) {
    if (!last.ok) {
      addOutboxNote(row.id, stamp, `The script did not finish: it ${describeFailure(last, row)} and printed nothing.`);
    } else if (!last.quiet) {
      addOutboxNote(row.id, stamp, 'The script finished but printed nothing, not even OK.');
    }
  }
  const sent = await deliver(row);
  const failure = last.ok ? null : `Both attempts failed: the last one ${describeFailure(last, row)}.`;
  return { sentTo: sent.sentTo, error: [failure, sent.error].filter(Boolean).join(' ') || null };
}

/** A claim nobody is finishing: the app quit, crashed or hung mid-run. */
async function settleInterrupted(row: CommandAutomation, claim: CommandRunClaim): Promise<void> {
  const child = claim.child;
  if (child?.startedAt && isSameAgentProcess(child.pid, child.startedAt, isPidAlive(child.pid))) {
    killCommandTree(child.pid);
  }
  const at = new Date(claim.at);
  addOutboxNote(
    row.id,
    at.getTime(),
    `${COMMAND_INTERRUPTED_ERROR} It may have saved what it saw without reporting it.`,
  );
  const sent = await deliver(row);
  recordCommandRun(row.id, {
    at,
    sentTo: sent.sentTo,
    error: [COMMAND_INTERRUPTED_ERROR, sent.error].filter(Boolean).join(' '),
  });
}

/** Another run, here or in a live process, owns this claim. */
function claimIsLive(row: CommandAutomation, claim: CommandRunClaim): boolean {
  if (claim.pid === process.pid) return running.has(row.id);
  // Both attempts at their time limit, with room to send.
  const stale = (2 * row.timeoutMinutes + 10) * 60_000;
  return Date.now() - new Date(claim.at).getTime() < stale && isPidAlive(claim.pid);
}

/** Hold the automation so nothing else runs it, and re-arm afterwards. */
async function holding(id: string, work: (signal: AbortSignal) => Promise<void>): Promise<void> {
  const abort = new AbortController();
  running.set(id, abort);
  try {
    await work(abort.signal);
  } finally {
    if (running.get(id) === abort) running.delete(id);
  }
  // Not after a throw: the caller decides when to try again.
  if (abort.signal.reason !== 'quit') scheduleRearm();
}

/**
 * Run now, or the due timer (`dueAt`, the occurrence it is firing). Returns the
 * row unchanged when it is already running.
 */
export async function fireCommandAutomation(
  id: string,
  opts: { dueAt?: number } = {},
): Promise<CommandAutomation> {
  const row = getCommandAutomation(id);
  if (!row) throw new Error(`Automation not found: ${id}`);
  if (!hasCommandSealKey()) throw new Error('Command automations run only in Sideboard.app.');
  if (running.has(row.id) || (row.pendingRun && claimIsLive(row, row.pendingRun))) return row;
  await holding(row.id, async (signal) => {
    if (row.pendingRun) await settleInterrupted(row, row.pendingRun);
    const startedAt = new Date();
    const claimed = claimCommandRun(row.id, startedAt, opts.dueAt != null ? new Date(opts.dueAt) : null);
    if (!claimed) return;
    let result: { sentTo: string | null; error: string | null } | null;
    try {
      result = await runAttempts(claimed, startedAt, signal);
    } catch (err) {
      result = { sentTo: null, error: err instanceof Error ? err.message : String(err) };
    }
    if (result) recordCommandRun(row.id, { at: startedAt, ...result });
  });
  return getCommandAutomation(row.id) ?? row;
}

function clearTimer(id: string): void {
  const timer = timers.get(id);
  if (timer) clearTimeout(timer);
  timers.delete(id);
}

function setTimer(id: string, delay: number, run: () => void): void {
  clearTimer(id);
  const wait = Math.min(Math.max(MIN_ARM_DELAY_MS, delay), SET_TIMEOUT_MAX);
  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id);
      run();
    }, wait),
  );
}

function scheduleRearm(): void {
  if (rearmTimer || !isThisProcessDesktopHost()) return;
  rearmTimer = setTimeout(() => {
    rearmTimer = null;
    armCommandAutomations();
  }, MIN_ARM_DELAY_MS);
}

function armOne(row: CommandAutomation): void {
  clearTimer(row.id);
  if (running.has(row.id)) return;
  const claim = row.pendingRun;
  if (claim) {
    if (claimIsLive(row, claim)) setTimer(row.id, FOREIGN_CLAIM_RECHECK_MS, armCommandAutomations);
    else {
      void holding(row.id, () => settleInterrupted(row, claim)).catch(() =>
        setTimer(row.id, FOREIGN_CLAIM_RECHECK_MS, armCommandAutomations),
      );
    }
    return;
  }
  if (!row.enabled || !row.nextRunAt) return;
  const due = new Date(row.nextRunAt).getTime();
  if (Number.isNaN(due)) return;
  setTimer(row.id, due - Date.now(), () => {
    const live = getCommandAutomation(row.id);
    if (!live?.enabled || !live.nextRunAt) return;
    const next = new Date(live.nextRunAt).getTime();
    if (next > Date.now() + MIN_ARM_DELAY_MS || live.pendingRun || running.has(live.id)) {
      armOne(live);
      return;
    }
    void fireCommandAutomation(live.id, { dueAt: next }).catch(() => scheduleRearm());
  });
}

/** Set timers and settle cut-off runs. Desktop host only; safe to call any number of times. */
export function armCommandAutomations(): void {
  if (!isThisProcessDesktopHost() || !hasCommandSealKey()) return;
  const rows = listCommandAutomations();
  const live = new Set(rows.map((row) => row.id));
  for (const id of [...timers.keys()]) if (!live.has(id)) clearTimer(id);
  for (const row of rows) {
    try {
      armOne(row);
    } catch {
      // One bad row does not stop the others.
    }
  }
}

/** Stop timers and commands on quit. Claims stay, so the next launch records the runs as failed. */
export function stopCommandRuns(): void {
  for (const id of [...timers.keys()]) clearTimer(id);
  if (rearmTimer) clearTimeout(rearmTimer);
  rearmTimer = null;
  for (const abort of running.values()) abort.abort('quit');
  running.clear();
}
