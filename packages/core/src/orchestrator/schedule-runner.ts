import {
  coerceOrchestratorAgent,
  type OrchestratorAgentKind,
} from '../agents/orchestrator-capable.js';
import { isThisProcessDesktopHost } from '../store/desktop-host.js';
import { isPidAlive } from './agent-pid.js';
import { resolveOrchestratorDefaults } from '../store/app-settings.js';
import {
  deleteSchedule,
  getSchedule,
  listSchedules,
  recordScheduleRun,
  type ScheduleRunClaim,
  type ScheduledTask,
} from '../store/schedules.js';
import { claimScheduleRun, noteScheduleRunChat, releaseScheduleClaim } from '../store/schedule-claim.js';
import { findThreadByRef } from '../store/thread-store.js';
import { persistPendingFileAttachments } from '../composer/stage-files.js';
import { armCommandAutomations } from './command-runner.js';
import { beforeCloudRun } from './command-state.js';
import { promptCloudRecord } from '../store/schedule-prompt-cloud.js';
import {
  armScheduleRunSweep,
  clearScheduleRunWatch,
  hasTurnHere,
  joinedMessageTime,
  recordOpenScheduleRun,
  watchScheduleTurns,
} from './schedule-outcome.js';
import type { GateRun } from './schedule-gate.js';
import { claimFromGate, gateFor, heldForCloud, PROMPT_HELD_ERROR, timerAt } from './schedule-gated.js';
import { scheduleOptionsAfterRefusedAgentSwitch, scheduleSendOptions } from './schedule-send-options.js';
import type { AgentKind, Thread, ThreadOptionsPatch } from '../types/thread.js';
import { fireTicketAssigned, resetTicketAssignWatch } from './ticket-assign-watch.js';

export {
  loadTicketAssignSnapshot,
  markTicketAssignNeedsBaseline,
} from '../store/ticket-assign-snapshot.js';
export {
  planTicketAssignLatch,
  repoForAssignedTicket,
  setTicketAssignHooks,
  ticketAssignKey,
  ticketAssignOpenPrompt,
} from './ticket-assign-watch.js';


const SET_TIMEOUT_MAX = 2_147_483_647;

/**
 * Shortest wait before a timer fires a due job, or re-arms after a fire. Arming
 * never fires inline and a fire's result never re-arms inline, so the runner
 * always yields to the event loop (an inline re-arm once spun the launch at 100% CPU).
 */
export const SCHEDULE_MIN_ARM_DELAY_MS = 1_000;

/** Look again at a job another live process is firing. */
const FOREIGN_CLAIM_RECHECK_MS = 60_000;

/**
 * A fire older than this is stale: a claim from a live pid (it may be recycled)
 * or a fire in this process that never finished. Its run is recorded as failed.
 */
export const SCHEDULE_FIRE_STALE_MS = 30 * 60_000;

export const INTERRUPTED_RUN_ERROR = 'Sideboard quit or stalled while this run was starting.';

export { PROMPT_GATE_BUSY_ERROR } from './schedule-gated.js';
export { scheduleOptionsAfterRefusedAgentSwitch, scheduleSendOptions } from './schedule-send-options.js';

export interface ScheduleSendOpts {
  attachments?: Thread['attachments'];
  /** Applied to an existing chat before the prompt is queued. */
  options?: ThreadOptionsPatch;
  /** A shared run waits behind the open turn: joined onto it, its end could not be told apart. */
  followUp?: 'queue';
}

export interface ScheduleFireDeps {
  findThread: (id: string) => Thread | null;
  send: (id: string, prompt: string, opts?: ScheduleSendOpts) => Promise<Thread>;
  startOrchestration: (opts: {
    goal: string;
    agent: AgentKind;
    model?: string | null;
    autonomy?: Thread['autonomy'];
    effort?: Thread['effort'];
    fast?: boolean;
    planMode?: boolean;
    attachments?: Thread['attachments'];
    /** Archive this new chat when the run finishes. Omit to keep the chat. */
    ephemeralAutomationId?: string;
    ephemeralTitle?: string;
    /** The new chat exists and its prompt has not been sent yet. */
    onChatCreated?: (threadId: string) => void;
  }) => Promise<Thread>;
  /** Delete a chat the fire opened and never sent its prompt to. */
  discardChat?: (id: string) => Promise<void>;
}

let fireHooks: ScheduleFireDeps | null = null;
const timers = new Map<string, ReturnType<typeof setTimeout>>();
/**
 * Jobs this process is firing. Arming skips them; each fire re-arms when it
 * finishes. A watchdog expires one stuck past {@link SCHEDULE_FIRE_STALE_MS},
 * and the stale fire's late result is ignored (it is no longer the entry here).
 */
interface LocalFire {
  startedAt: number;
  watchdog: ReturnType<typeof setTimeout>;
}
const firing = new Map<string, LocalFire>();
let rearmTimer: ReturnType<typeof setTimeout> | null = null;

/** Test injection. */
export function setScheduleFireHooks(next: ScheduleFireDeps | null): void {
  fireHooks = next;
}

export function formatScheduledPrompt(name: string, prompt: string): string {
  return `[Scheduled: ${name}]\n${prompt}`;
}

export function clearScheduleTimers(): void {
  for (const timer of timers.values()) clearTimeout(timer);
  timers.clear();
  for (const fire of firing.values()) clearTimeout(fire.watchdog);
  firing.clear();
  if (rearmTimer) clearTimeout(rearmTimer);
  rearmTimer = null;
  clearScheduleRunWatch();
  resetTicketAssignWatch();
}


async function defaultDeps(): Promise<ScheduleFireDeps> {
  const { getOrchestrator, startOrchestration } = await import('./orchestrator.js');
  const orch = getOrchestrator();
  watchScheduleTurns(orch);
  return {
    findThread: (id) => findThreadByRef(id),
    send: async (id, prompt, opts) => {
      if (opts?.options && Object.keys(opts.options).length > 0) {
        try {
          orch.setThreadOptions(id, opts.options);
        } catch {
          // Mid-chat provider switches are refused. Model belongs to that agent.
          const rest = scheduleOptionsAfterRefusedAgentSwitch(opts.options);
          if (Object.keys(rest).length > 0) {
            try {
              orch.setThreadOptions(id, rest);
            } catch {
              // The prompt still sends with the chat's current options.
            }
          }
        }
      }
      const thread = findThreadByRef(id);
      const attachments = thread
        ? persistPendingFileAttachments(thread.worktreePath, opts?.attachments ?? [])
        : (opts?.attachments ?? []);
      return orch.send(id, prompt, { attachments, followUp: opts?.followUp });
    },
    startOrchestration: (opts) => startOrchestration(opts),
    discardChat: (id) => orch.purge(id),
  };
}

function pickAgent(schedule: ScheduledTask): OrchestratorAgentKind {
  if (schedule.agent) return schedule.agent;
  return coerceOrchestratorAgent(resolveOrchestratorDefaults().agent);
}


/** A chat with no prompt sent or queued: what a fire leaves when it stops before sending. */
function isEmptyChat(thread: Thread): boolean {
  return thread.messages.length === 0 && thread.queue.length === 0 && thread.status !== 'running';
}

function findChat(id: string): Thread | null {
  return fireHooks ? fireHooks.findThread(id) : findThreadByRef(id);
}

/** Remove the fresh chat a fire opened when its prompt never went in. */
async function discardEmptyChat(deps: ScheduleFireDeps | null, id: string): Promise<boolean> {
  const chat = findChat(id);
  if (!chat || !isEmptyChat(chat)) return false;
  const discard = (deps ?? fireHooks ?? (await defaultDeps())).discardChat;
  if (!discard) return false;
  try {
    await discard(id);
    return true;
  } catch {
    return false;
  }
}

/** Another fire, here or in a live process, owns this claim. */
function claimIsLive(id: string, claim: ScheduleRunClaim, now = Date.now()): boolean {
  if (claim.pid === process.pid) return firingHere(id, now);
  if (now - new Date(claim.at).getTime() > SCHEDULE_FIRE_STALE_MS) return false;
  return isPidAlive(claim.pid);
}

/** A fire in this process that is still within its time. A stale one is expired first. */
function firingHere(id: string, now = Date.now()): boolean {
  const fire = firing.get(id);
  if (!fire) return false;
  if (now - fire.startedAt < SCHEDULE_FIRE_STALE_MS) return true;
  expireLocalFire(id, fire);
  return false;
}

/**
 * Give up on a fire in this process that never finished: forget it, settle its
 * claim as an interrupted run (a failure unless the prompt went in), and re-arm.
 */
function expireLocalFire(id: string, fire: LocalFire): void {
  if (firing.get(id) !== fire) return;
  clearTimeout(fire.watchdog);
  firing.delete(id);
  try {
    const live = getSchedule(id);
    if (live?.pendingRun?.pid === process.pid) settleInterruptedRun(live, live.pendingRun);
  } catch {
    // Best-effort: the next arm settles a leftover claim.
  }
  scheduleRearm();
}

/**
 * A claim nobody is finishing: the app quit, crashed, or hung mid-start. The
 * occurrence already moved on (the claim advanced `nextRunAt`), so this only
 * writes the run: success when its chat has the prompt, else a failure that
 * counts toward the back-off, and an empty chat it opened is removed.
 */
function settleInterruptedRun(schedule: ScheduledTask, claim: ScheduleRunClaim): ScheduledTask {
  const chat = claim.threadId ? findChat(claim.threadId) : null;
  const sent = chat != null && !isEmptyChat(chat);
  const firedAt = new Date(claim.at);
  // A run is over when its turn is, not when its prompt went in.
  const running =
    sent && hasTurnHere(chat)
      ? { pid: process.pid, sent: formatScheduledPrompt(schedule.name, schedule.prompt).trim() }
      : undefined;
  const settled = recordScheduleRun(
    schedule.id,
    sent
      ? { lastThreadId: chat.id, lastError: null, firedAt, running }
      : { lastThreadId: null, lastError: INTERRUPTED_RUN_ERROR, firedAt },
  );
  if (running) armScheduleRunSweep(listenForTurns);
  if (!sent && claim.threadId) void discardEmptyChat(null, claim.threadId);
  return settled;
}

/** Hear turns end, for the runs still open. */
async function listenForTurns(): Promise<void> {
  if (fireHooks) return;
  const { getOrchestrator } = await import('./orchestrator.js');
  watchScheduleTurns(getOrchestrator());
}

/** Re-arm on a timer after a fire, never from its result inline. One pending re-arm at a time. */
function scheduleRearm(): void {
  if (rearmTimer || !isThisProcessDesktopHost()) return;
  rearmTimer = setTimeout(() => {
    rearmTimer = null;
    armSchedules();
  }, SCHEDULE_MIN_ARM_DELAY_MS);
}

/**
 * Fire a schedule now (Run now / due timer). `send` still defers drain to the
 * desktop host when it is alive. The occurrence is claimed on disk before any
 * slow work, so it fires at most once even across a crash or relaunch.
 *
 * `dueAt` is set only by the due timer: the occurrence it is firing. The next
 * run is computed past it even when the timer fires a little early. Run now
 * omits it, so an early manual run leaves the next occurrence to fire.
 */
export async function fireSchedule(
  id: string,
  opts: { dueAt?: number } = {},
): Promise<ScheduledTask> {
  const found = getSchedule(id);
  if (!found) throw new Error(`Automation not found: ${id}`);
  if (firingHere(found.id)) return found;
  const fresh = getSchedule(found.id) ?? found; // Expiring a stale fire here rewrites the row.
  if (fresh.pendingRun && claimIsLive(fresh.id, fresh.pendingRun)) return fresh;
  if (heldForCloud(fresh.id)) throw new Error(PROMPT_HELD_ERROR);
  const fire: LocalFire = {
    startedAt: Date.now(),
    watchdog: setTimeout(() => expireLocalFire(fresh.id, fire), SCHEDULE_FIRE_STALE_MS),
  };
  fire.watchdog.unref?.();
  firing.set(fresh.id, fire);
  /** False once the watchdog expired this fire: its late result writes nothing. */
  const current = () => firing.get(fresh.id) === fire;
  let schedule: ScheduledTask;
  let firedAt = new Date();
  /** The cloud's claim on this run, when it shares the automation. Closed once, here or at the turn's end. */
  let claim: GateRun | null = null;
  let closed = false;
  let gated = false;
  const drop = () => {
    clearTimeout(fire.watchdog);
    firing.delete(fresh.id);
  };
  try {
    if (fresh.pendingRun) settleInterruptedRun(fresh, fresh.pendingRun);
    const dueAt = opts.dueAt != null ? new Date(opts.dueAt) : null;
    const gate = gateFor(fresh);
    gated = gate != null;
    if (gate) claim = await claimFromGate(gate, fresh.id, opts.dueAt);
    // What a cloud run of it saw is written here first (cloud/automation/mac-state-files.ts),
    // before this run claims it: a claimed one's files are left alone.
    const cloudFirst = (!gate || claim) && promptCloudRecord(fresh.id) != null;
    if (cloudFirst) await beforeCloudRun(fresh.id);
    if (gate || cloudFirst) {
      const live = getSchedule(fresh.id);
      // Deleted, turned off, or taken by another process while it asked: nothing runs here.
      const taken = live?.pendingRun && live.pendingRun.pid !== process.pid && claimIsLive(live.id, live.pendingRun);
      if ((gate && !claim) || !current() || !live || taken || (dueAt && !live.enabled)) {
        claim?.done(false);
        drop();
        scheduleRearm();
        return live ?? fresh;
      }
      firedAt = new Date();
    }
    schedule = claimScheduleRun(fresh.id, firedAt, process.pid, dueAt);
  } catch (err) {
    claim?.done(false);
    drop();
    // Timers armed while it asked left this one out, so a refusal arms it again.
    if (gated) scheduleRearm();
    throw err;
  }
  const record = (result: Parameters<typeof recordScheduleRun>[1]): ScheduledTask =>
    current() ? recordScheduleRun(schedule.id, result) : (getSchedule(schedule.id) ?? schedule);
  /** The prompt is in `chat`; `before` is an existing chat as it was sent to. */
  const sentTo = (chat: Thread, sent: string, before: Thread | null = null): ScheduledTask => {
    // A chat the cloud already runs, or an outside agent's inbox, has no turn here to wait for.
    if (current() && hasTurnHere(chat)) {
      const from = before ? joinedMessageTime(before, chat, sent.trim()) : undefined;
      const open = recordOpenScheduleRun(schedule.id, { chatId: chat.id, sent, firedAt, claim, from });
      closed = true;
      armScheduleRunSweep(listenForTurns);
      return open;
    }
    const task = record({ lastThreadId: chat.id, lastError: null, firedAt });
    if (claim && current()) {
      closed = true;
      claim.done(true);
    }
    return task;
  };
  let deps: ScheduleFireDeps | null = null;
  const opened: { chat: string | null } = { chat: null };
  try {
    if (schedule.when.kind === 'ticket-assigned') return await fireTicketAssigned(schedule);
    deps = fireHooks ?? (await defaultDeps());
    const prompt = formatScheduledPrompt(schedule.name, schedule.prompt);
    const target = schedule.threadId ? deps.findThread(schedule.threadId) : null;
    if (schedule.threadId && (!target || target.status === 'archived')) {
      deleteSchedule(schedule.id);
      return {
        ...schedule,
        enabled: false,
        pendingRun: null,
        lastError: 'Removed because its chat is archived or gone.',
      };
    }
    if (target) {
      const sent = await deps.send(target.id, prompt, {
        attachments: schedule.attachments,
        options: scheduleSendOptions(schedule),
        ...(claim ? { followUp: 'queue' as const } : {}),
      });
      return sentTo(sent, prompt, target);
    }
    // A Global job (no chat) opens a fresh chat. Archive it when the run
    // finishes unless archiveChat is off, so a morning run can stay open.
    const archiveFresh = schedule.archiveChat !== false;
    const created = await deps.startOrchestration({
      goal: prompt,
      agent: pickAgent(schedule),
      model: schedule.model,
      ...(schedule.effort ? { effort: schedule.effort } : {}),
      ...(schedule.fast != null ? { fast: schedule.fast } : {}),
      ...(schedule.planMode != null ? { planMode: schedule.planMode } : {}),
      ...(schedule.autonomy ? { autonomy: schedule.autonomy } : {}),
      attachments: schedule.attachments,
      ...(archiveFresh ? { ephemeralAutomationId: schedule.id } : {}),
      ephemeralTitle: schedule.name,
      onChatCreated: (threadId) => {
        opened.chat = threadId;
        noteScheduleRunChat(schedule.id, threadId);
      },
    });
    return sentTo(created, prompt);
  } catch (err) {
    // A fresh chat whose prompt never went in is removed, not left empty.
    const kept = opened.chat && !(await discardEmptyChat(deps, opened.chat)) ? opened.chat : null;
    const lastError = err instanceof Error ? err.message : String(err);
    if (!getSchedule(schedule.id)) return { ...schedule, pendingRun: null, lastError };
    return record({ lastThreadId: kept, lastError, firedAt });
  } finally {
    // The prompt never went in: the run did not count.
    if (!closed) claim?.done(false);
    if (current()) {
      clearTimeout(fire.watchdog);
      firing.delete(schedule.id);
      try {
        releaseScheduleClaim(schedule.id);
      } catch {
        // Best-effort: a stale claim is settled on the next arm.
      }
    }
    scheduleRearm();
  }
}

function clearTimer(id: string): void {
  const timer = timers.get(id);
  if (timer) clearTimeout(timer);
  timers.delete(id);
}

function setTimer(id: string, delay: number, run: () => void): void {
  clearTimer(id);
  const wait = Math.min(Math.max(SCHEDULE_MIN_ARM_DELAY_MS, delay), SET_TIMEOUT_MAX);
  timers.set(
    id,
    setTimeout(() => {
      timers.delete(id);
      run();
    }, wait),
  );
}

function rearmLive(id: string): void {
  const live = getSchedule(id);
  if (live) armOne(live);
}

function armOne(schedule: ScheduledTask): void {
  clearTimer(schedule.id);
  // Already firing here: that fire re-arms when it finishes, success or not.
  if (firingHere(schedule.id)) return;
  let task = getSchedule(schedule.id) ?? schedule; // Expiring a stale fire rewrites the row.
  const claim = task.pendingRun;
  if (claim) {
    if (claimIsLive(task.id, claim)) {
      if (task.enabled) setTimer(task.id, FOREIGN_CLAIM_RECHECK_MS, () => rearmLive(task.id));
      return;
    }
    task = settleInterruptedRun(task, claim);
  }
  if (!task.enabled) return;
  const at = timerAt(task);
  if (at == null) return;
  setTimer(task.id, at - Date.now(), () => {
    const live = getSchedule(task.id);
    if (!live?.enabled) return;
    const due = timerAt(live);
    if (due == null) return;
    if (due > Date.now() + 1_000 || live.pendingRun || firingHere(live.id)) {
      armOne(live);
      return;
    }
    // Its finish re-arms on a timer. Passing `due` moves the job past this
    // occurrence even when the timer fired just before it.
    void fireSchedule(live.id, { dueAt: due }).catch(() => scheduleRearm());
  });
}

/**
 * Arm (or catch-up) enabled schedules. Only the desktop host holds timers;
 * MCP/CLI persist the store and the desktop watcher re-arms. Safe to call any
 * number of times: it only sets timers, and skips a job that is firing.
 */
export function armSchedules(): void {
  if (!isThisProcessDesktopHost()) return;
  armCommandAutomations();
  armScheduleRunSweep(listenForTurns);
  const rows = listSchedules();
  const live = new Set(rows.map((row) => row.id));
  for (const id of [...timers.keys()]) {
    if (!live.has(id)) clearTimer(id);
  }
  for (const schedule of rows) {
    try {
      armOne(schedule);
    } catch {
      // One bad row (deleted mid-arm) does not stop the others.
    }
  }
}
