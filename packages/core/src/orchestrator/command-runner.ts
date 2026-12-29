/**
 * Runs command automations on their own clock, in the desktop app only, with no model. A crashed or timed-out run is
 * retried once; whatever either attempt printed, other than one OK line, goes to the named chat, or to Needs you when
 * it cannot. There is no back-off: a check keeps its interval however often it fails. One the cloud also runs asks
 * first (schedule-gate.ts).
 */
import { randomUUID } from 'node:crypto';
import { updateAdvancedSettings, caffeinateWhileSchedulesEnabled } from '../store/app-settings.js';
import {
  claimCommandRun,
  COMMAND_NEEDS_YOU,
  deleteCommandDefinition,
  getCommandAutomation,
  listCommandAutomations,
  noteCommandChild,
  pruneCommandKeys,
  recordCommandRun,
  saveCommandDefinition,
  skipCommandRun,
  type CommandAutomation,
  type CommandRunClaim,
} from '../store/command-automations.js';
import {
  commandSecrets,
  keepCommandKeys,
  readCommandKeys,
  redactKeys,
  setCommandKeys,
} from '../store/command-keys.js';
import { takeCommandRunRequests } from '../store/command-run-requests.js';
import { removePreviousVersion, savePreviousVersion } from '../store/command-versions.js';
import { promptAutomation, removePromptAutomation } from '../store/schedule-command.js';
import {
  checkCommandDraft,
  checkKeys,
  commandSealMatches,
  commandSealProblem,
  hasCommandSealKey,
  type CommandDefinition,
  type CommandDraft,
  type CommandEnvPin,
} from '../store/command-definition.js';
import { isThisProcessDesktopHost } from '../store/desktop-host.js';
import { removeCommandReports,
  commandMessageDigest, saveCommandReport } from '../store/command-reports.js';
import { savedEnvKeysFor } from '../store/env-scope.js';
import { findThreadByRef } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { isPidAlive, isSameAgentProcess, pidStartedAt } from './agent-pid.js';
import { commandEnv } from './command-env.js';
import { killCommandTree, runCommandAttempt } from './command-exec.js';
import { describeFailure, runCommandAttempts, tryRestore, type CommandAttemptRecord } from './command-run.js';
import {
  addOutboxNote,
  outboxMessage,
  readOutbox,
  removeOutbox,
  removeOutboxEntries,
} from './command-outbox.js';
import { GATE_ENDED_ERROR, scheduleGate } from './schedule-gate.js';
import { cloudStateHooks, dropReportedState, dropState, holdsState, restoreState } from './command-state.js';

export const COMMAND_INTERRUPTED_ERROR = 'Sideboard quit or stalled while this command was running.';
export const COMMAND_CHANGED_ERROR =
  'Changed outside Sideboard, or saved with an earlier key. Open it and save it to approve it again.';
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
/** Automations whose leftovers this process has already tried to clear. */
const recovered = new Set<string>();

let notify: () => void = () => {};

/**
 * Called when a run ends. The window cannot rely on watching the file: a quick
 * run writes it twice within milliseconds, and the watcher drops the second.
 */
export function onCommandRunsChanged(listener: () => void): void {
  notify = listener;
}

/** Test injection. */
export function setCommandRunHooks(next: Partial<CommandRunDeps> | null): void {
  deps = { ...defaultDeps, ...next };
}

export function isCommandRunning(id: string): boolean {
  return running.has(id);
}

/** Why this automation cannot run right now; null when it can. */
export function commandBlocked(row: CommandAutomation): string | null {
  return commandSealProblem() ?? (hasCommandSealKey() && !commandSealMatches(row) ? COMMAND_CHANGED_ERROR : null);
}

/** The chat is archived or gone. The automation still runs; its output waits in Needs you. */
export function commandChatGone(row: CommandAutomation): boolean {
  const thread = deps.findThread(row.threadId);
  return !thread || thread.status === 'archived';
}

/**
 * The chat whose environment the command gets. A gone chat stands in by its
 * project folder only: its worktree may be removed and must not be recreated.
 */
function envThread(row: CommandAutomation): Thread {
  const thread = deps.findThread(row.threadId);
  if (thread && thread.status !== 'archived') return thread;
  return { ...thread, id: row.threadId, repoPath: row.project, worktreePath: '' } as Thread;
}

/** What the person is asked to confirm, and what is then sealed. */
export interface PreparedCommand extends CommandEnvPin {
  definition: CommandDefinition;
  chat: Thread;
  /** Key values the person typed. Never shown back. */
  keyValues: Record<string, string>;
}

/** `id` is the automation being changed, which may still be a prompt automation. */
export function prepareCommandAutomation(draft: CommandDraft, id?: string | null): PreparedCommand {
  const definition = checkCommandDraft(draft);
  const chat = deps.findThread(definition.threadId);
  if (!chat || chat.status === 'archived') throw new Error(COMMAND_TARGET_GONE_ERROR);
  const project = chat.repoPath || chat.worktreePath || '';
  const keyValues = checkKeys(draft.keys).values;
  const saved = id ? readCommandKeys(id) : {};
  const missing = definition.keyNames.find((name) => !keyValues[name] && !saved[name]);
  if (missing) throw new Error(`Type a value for the key ${missing}`);
  return {
    definition: { ...definition, threadId: chat.id },
    envKeys: savedEnvKeysFor(project),
    project,
    chat,
    keyValues,
  };
}

/**
 * Change a prompt automation into a command automation on the same id. The
 * prompt is kept as the version to restore.
 */
function convertPrompt(prepared: PreparedCommand, id: string): CommandAutomation {
  const prompt = promptAutomation(id);
  if (!prompt) throw new Error(`Automation not found: ${id}`);
  if (prompt.pendingRun) throw new Error('It is running. Try again when it finishes.');
  savePreviousVersion(id, { kind: 'prompt', schedule: prompt });
  const row = saveCommandDefinition(prepared.definition, prepared, null, id);
  removePromptAutomation(id);
  return row;
}

export function keepAwakeFor(enabled: boolean): void {
  if (enabled && !caffeinateWhileSchedulesEnabled()) updateAdvancedSettings({ caffeinateWhileSchedules: true });
}

/** Save what the person confirmed. Desktop only: it needs the seal key. */
export function commitCommandAutomation(prepared: PreparedCommand, id?: string | null): CommandAutomation {
  const target = id ?? randomUUID();
  // Keys first: a crash after the row is saved must not leave it without them.
  setCommandKeys(target, prepared.keyValues);
  const row =
    id && !getCommandAutomation(id)
      ? convertPrompt(prepared, id)
      : saveCommandDefinition(prepared.definition, prepared, id, target);
  pruneCommandKeys(row.id, row.keyNames);
  keepAwakeFor(row.enabled);
  armCommandAutomations();
  return row;
}

/** Put back anything held, then drop the copy. The person is removing the automation. */
function discardState(id: string): void {
  try {
    restoreState(id);
  } catch (err) {
    console.error('command automation state:', err);
  }
  dropState(id);
}

export function deleteCommandAutomation(id: string): void {
  deleteCommandDefinition(id);
  const run = running.get(id);
  run?.abort('deleted');
  clearTimer(id);
  removeOutbox(id);
  removeCommandReports(id);
  keepCommandKeys(id, new Set());
  removePreviousVersion(id);
  // A running command puts its own state back once it has exited.
  if (!run) discardState(id);
  recovered.delete(id);
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err));

interface Delivery {
  /** A chat id, `needs-you`, or null when there was nothing to say. */
  sentTo: string | null;
  error: string | null;
  /** The output has been delivered, so the state copy can go. */
  saved: boolean;
}

/**
 * Send everything waiting in the outbox to the chat, or leave it in Needs you
 * when there is no chat to send to. A failed send keeps it in the outbox for
 * the next run or launch.
 */
async function deliver(row: CommandAutomation): Promise<Delivery> {
  // A cut-off attempt's file is still as the command wrote it.
  const secrets = commandSecrets(readCommandKeys(row.id));
  const entries = readOutbox(row.id).map((entry) => ({ ...entry, output: redactKeys(entry.output, secrets) }));
  const text = outboxMessage(row.name, entries);
  if (!text) {
    removeOutboxEntries(entries);
    return { sentTo: null, error: null, saved: true };
  }
  // A row changed elsewhere may name a chat the person never chose.
  const reason = commandBlocked(row) ?? (commandChatGone(row) ? COMMAND_TARGET_GONE_ERROR : null);
  if (!reason) {
    try {
      await deps.send(row.threadId, text);
    } catch (err) {
      return { sentTo: null, error: `The output is waiting to be sent: ${message(err)}`, saved: false };
    }
  }
  const sentTo = reason ? null : row.threadId;
  try {
    saveCommandReport(row.id, {
      at: new Date(entries[0]!.stamp).toISOString(),
      sentTo,
      reason,
      text: outboxMessage(row.name, entries, Number.POSITIVE_INFINITY)!,
      ...(sentTo ? { digest: commandMessageDigest(text) } : {}),
    });
  } catch (err) {
    // The chat has it. Otherwise nothing does yet: keep it to send next time.
    if (!sentTo) return { sentTo: null, error: `The output could not be saved: ${message(err)}`, saved: false };
  }
  removeOutboxEntries(entries);
  return { sentTo: sentTo ?? COMMAND_NEEDS_YOU, error: null, saved: true };
}

type RunResult = { sentTo: string | null; error: string | null; attempts?: CommandAttemptRecord[] };

/** The run, then the send. Null when stopped by quit or delete. */
async function runAttempts(
  row: CommandAutomation,
  startedAt: Date,
  signal: AbortSignal,
): Promise<RunResult | null> {
  const blocked = commandBlocked(row);
  if (blocked) return { sentTo: null, error: `${blocked} The command was not run.` };
  const saved = readCommandKeys(row.id);
  const missing = row.keyNames.find((name) => !saved[name]);
  if (missing) return { sentTo: null, error: `The key ${missing} is not saved. The command was not run.` };
  const keys = Object.fromEntries(row.keyNames.map((name) => [name, saved[name]!]));
  const env = { ...(await deps.env(envThread(row), row.cwd, row.envKeys)), ...row.variables, ...keys };
  const { attempts, last, stateError: restoreError } = await runCommandAttempts(
    { ...row, env, secrets: commandSecrets(keys, env) },
    startedAt.getTime(),
    {
      signal,
      attempt: deps.attempt,
      onStart: (pid) => noteCommandChild(row.id, { pid, startedAt: pidStartedAt(pid) }),
    },
  );
  if (signal.reason === 'deleted') discardState(row.id);
  if (signal.aborted || !last) return null;
  let stateError = restoreError;
  const sent = await deliver(row);
  if (!sent.saved) stateError = tryRestore(row.id);
  else if (!stateError) dropReportedState(row.id, last.ok);
  const failure = last.ok ? null : `Both attempts failed: the last one ${describeFailure(last, row.timeoutMinutes)}.`;
  return { sentTo: sent.sentTo, error: [failure, sent.error, stateError].filter(Boolean).join(' ') || null, attempts };
}

/** A claim nobody is finishing: the app quit, crashed or hung mid-run. */
async function settleInterrupted(row: CommandAutomation, claim: CommandRunClaim, why = COMMAND_INTERRUPTED_ERROR): Promise<void> {
  const child = claim.child;
  if (child?.startedAt && isSameAgentProcess(child.pid, child.startedAt, isPidAlive(child.pid))) {
    killCommandTree(child.pid);
  }
  const held = holdsState(row.id);
  const stateError = tryRestore(row.id);
  const at = new Date(claim.at);
  const about =
    held && !stateError
      ? 'Its state files were put back, so the next run looks again.'
      : 'It may have saved what it saw without reporting it.';
  addOutboxNote(row.id, at.getTime(), `${why} ${about}`);
  const sent = await deliver(row);
  if (sent.saved && !stateError) dropState(row.id);
  recordCommandRun(row.id, {
    at,
    sentTo: sent.sentTo,
    error: [why, sent.error, stateError].filter(Boolean).join(' '),
  });
}

/** Output or a state copy left over with no claim: a run that could save its result nowhere. */
async function recoverLeftovers(row: CommandAutomation): Promise<void> {
  const stateError = tryRestore(row.id);
  const sent = await deliver(row);
  if (sent.saved && !stateError) dropState(row.id);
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
    // Not on quit: the window is closing.
    if (abort.signal.reason !== 'quit') notify();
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
  if (!hasCommandSealKey()) throw new Error(commandSealProblem() ?? 'Command automations run only in Sideboard.app.');
  if (running.has(row.id) || (row.pendingRun && claimIsLive(row, row.pendingRun))) return row;
  await holding(row.id, async (signal) => {
    if (row.pendingRun) await settleInterrupted(row, row.pendingRun);
    const dueAt = opts.dueAt != null ? new Date(opts.dueAt) : null;
    // Only one the cloud also runs waits here: for the rest there is no gate and no await.
    const gate = scheduleGate(row.id);
    const turn = gate ? await gate.claim(row.id, { manual: dueAt == null }) : null;
    if (turn?.skip) skipCommandRun(row.id, new Date(), dueAt);
    if (!turn || turn.run) await cloudStateHooks()?.beforeRun(row.id);
    if (signal.aborted || (turn && !turn.run)) return void (signal.reason === 'deleted' && turn?.run?.done(false));
    // Paused or removed while the claim waited: nothing runs here, and the claim is closed.
    if (turn && row.enabled && !getCommandAutomation(row.id)?.enabled) return void turn.run?.done(false);
    const startedAt = new Date();
    const claimed = claimCommandRun(row.id, startedAt, dueAt);
    const ended = turn?.run?.ended;
    if (!claimed) return void turn?.run?.done(false);
    let result: RunResult | null;
    try {
      result = await runAttempts(claimed, startedAt, ended ? AbortSignal.any([signal, ended]) : signal);
    } catch (err) {
      result = { sentTo: null, error: err instanceof Error ? err.message : String(err) };
    }
    const cut = !result && ended?.aborted && !signal.aborted ? getCommandAutomation(row.id) : null;
    if (result) recordCommandRun(row.id, { at: startedAt, ...result });
    else if (cut?.pendingRun) await settleInterrupted(cut, cut.pendingRun, GATE_ENDED_ERROR);
    // A quit leaves it for the next launch to report.
    if (signal.reason !== 'quit') turn?.run?.done(result?.attempts?.at(-1)?.status === 'exit0');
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

/** When its timer may fire it: the host's time for one the cloud shares, else its own. NaN: not at all. */
function dueTime(row: CommandAutomation): number {
  const own = row.nextRunAt ? new Date(row.nextRunAt).getTime() : Number.NaN;
  return scheduleGate(row.id)?.dueAt(row.id, own) ?? own;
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
  if (!recovered.has(row.id)) {
    recovered.add(row.id);
    if (holdsState(row.id) || readOutbox(row.id).length) {
      void holding(row.id, () => recoverLeftovers(row)).catch((err: unknown) => {
        console.error('command automation leftovers:', err);
        // Its timer still has to be set.
        scheduleRearm();
      });
      return;
    }
  }
  if (!hasCommandSealKey() || !row.enabled) return;
  const due = dueTime(row);
  if (Number.isNaN(due)) return;
  setTimer(row.id, due - Date.now(), () => {
    const live = getCommandAutomation(row.id);
    if (!live?.enabled) return;
    const next = dueTime(live);
    if (Number.isNaN(next)) return;
    if (next > Date.now() + MIN_ARM_DELAY_MS || live.pendingRun || running.has(live.id)) {
      armOne(live);
      return;
    }
    void fireCommandAutomation(live.id, { dueAt: next }).catch(() => scheduleRearm());
  });
}

/** Set timers and settle cut-off runs. Desktop host only; safe to call any number of times. */
export function armCommandAutomations(): void {
  // With a key that cannot be read nothing runs, but cut-off output still reaches the person.
  const keyed = hasCommandSealKey();
  if (!isThisProcessDesktopHost() || (!keyed && !commandSealProblem())) return;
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
  for (const id of keyed ? takeCommandRunRequests() : []) {
    if (live.has(id)) void fireCommandAutomation(id).catch(() => scheduleRearm());
  }
}

/** Stop timers and commands on quit. Claims stay, so the next launch records the runs as failed. */
export function stopCommandRuns(): void {
  for (const id of [...timers.keys()]) clearTimer(id);
  if (rearmTimer) clearTimeout(rearmTimer);
  rearmTimer = null;
  for (const abort of running.values()) abort.abort('quit');
  running.clear();
  recovered.clear();
}
