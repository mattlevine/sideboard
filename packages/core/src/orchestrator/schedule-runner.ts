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
import { scheduleAutoFireAt } from '../store/schedule-health.js';
import { findThreadByRef } from '../store/thread-store.js';
import { persistPendingFileAttachments } from '../composer/stage-files.js';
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

/** A claim older than this is stale even if its pid is alive (a recycled pid). */
const CLAIM_STALE_MS = 30 * 60_000;

export const INTERRUPTED_RUN_ERROR = 'Sideboard quit or stalled while this run was starting.';

export interface ScheduleSendOpts {
  attachments?: Thread['attachments'];
  /** Applied to an existing chat before the prompt is queued. */
  options?: ThreadOptionsPatch;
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
/** Jobs this process is firing. Arming skips them; each fire re-arms when it finishes. */
const firing = new Set<string>();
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
  firing.clear();
  if (rearmTimer) clearTimeout(rearmTimer);
  rearmTimer = null;
  resetTicketAssignWatch();
}


async function defaultDeps(): Promise<ScheduleFireDeps> {
  const { getOrchestrator, startOrchestration } = await import('./orchestrator.js');
  const orch = getOrchestrator();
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
      return orch.send(id, prompt, { attachments });
    },
    startOrchestration: (opts) => startOrchestration(opts),
    discardChat: (id) => orch.purge(id),
  };
}

/**
 * Drop agent and model after a mid-chat provider switch is refused.
 * Model ids are agent-specific; Auto (`null`) would still reset the chat.
 */
export function scheduleOptionsAfterRefusedAgentSwitch(
  options: ThreadOptionsPatch,
): ThreadOptionsPatch {
  const { agent: _agent, model: _model, ...rest } = options;
  return rest;
}

/** Composer choices to apply on an existing chat. Omitted fields stay as they are. */
export function scheduleSendOptions(schedule: ScheduledTask): ThreadOptionsPatch | undefined {
  const patch: ThreadOptionsPatch = {};
  if (schedule.agent) {
    patch.agent = schedule.agent;
    // Null model is Auto, and only when the composer saved an agent.
    patch.model = schedule.model;
  } else if (schedule.model) {
    patch.model = schedule.model;
  }
  if (schedule.effort) patch.effort = schedule.effort;
  if (schedule.fast != null) patch.fast = schedule.fast;
  if (schedule.planMode != null) patch.planMode = schedule.planMode;
  if (schedule.autonomy) patch.autonomy = schedule.autonomy;
  return Object.keys(patch).length > 0 ? patch : undefined;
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
  if (claim.pid === process.pid) return firing.has(id);
  if (now - new Date(claim.at).getTime() > CLAIM_STALE_MS) return false;
  return isPidAlive(claim.pid);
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
  const settled = recordScheduleRun(
    schedule.id,
    sent
      ? { lastThreadId: chat.id, lastError: null, firedAt }
      : { lastThreadId: null, lastError: INTERRUPTED_RUN_ERROR, firedAt },
  );
  if (!sent && claim.threadId) void discardEmptyChat(null, claim.threadId);
  return settled;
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
 */
export async function fireSchedule(id: string): Promise<ScheduledTask> {
  const found = getSchedule(id);
  if (!found) throw new Error(`Automation not found: ${id}`);
  if (firing.has(found.id)) return found;
  if (found.pendingRun && claimIsLive(found.id, found.pendingRun)) return found;
  firing.add(found.id);
  let schedule: ScheduledTask;
  const firedAt = new Date();
  try {
    if (found.pendingRun) settleInterruptedRun(found, found.pendingRun);
    schedule = claimScheduleRun(found.id, firedAt);
  } catch (err) {
    firing.delete(found.id);
    throw err;
  }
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
      });
      return recordScheduleRun(schedule.id, {
        lastThreadId: sent.id,
        lastError: null,
        firedAt,
      });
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
    return recordScheduleRun(schedule.id, {
      lastThreadId: created.id,
      lastError: null,
      firedAt,
    });
  } catch (err) {
    // A fresh chat whose prompt never went in is removed, not left empty.
    const kept = opened.chat && !(await discardEmptyChat(deps, opened.chat)) ? opened.chat : null;
    const lastError = err instanceof Error ? err.message : String(err);
    if (!getSchedule(schedule.id)) return { ...schedule, pendingRun: null, lastError };
    return recordScheduleRun(schedule.id, { lastThreadId: kept, lastError, firedAt });
  } finally {
    firing.delete(schedule.id);
    try {
      releaseScheduleClaim(schedule.id);
    } catch {
      // Best-effort: a stale claim is settled on the next arm.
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
  if (firing.has(schedule.id)) return;
  let task = schedule;
  const claim = task.pendingRun;
  if (claim) {
    if (claimIsLive(task.id, claim)) {
      if (task.enabled) setTimer(task.id, FOREIGN_CLAIM_RECHECK_MS, () => rearmLive(task.id));
      return;
    }
    task = settleInterruptedRun(task, claim);
  }
  if (!task.enabled) return;
  const at = scheduleAutoFireAt(task);
  if (at == null) return;
  setTimer(task.id, at - Date.now(), () => {
    const live = getSchedule(task.id);
    if (!live?.enabled) return;
    const due = scheduleAutoFireAt(live);
    if (due == null) return;
    if (due > Date.now() + 1_000 || live.pendingRun || firing.has(live.id)) {
      armOne(live);
      return;
    }
    // Its finish re-arms on a timer.
    void fireSchedule(live.id).catch(() => scheduleRearm());
  });
}

/**
 * Arm (or catch-up) enabled schedules. Only the desktop host holds timers;
 * MCP/CLI persist the store and the desktop watcher re-arms. Safe to call any
 * number of times: it only sets timers, and skips a job that is firing.
 */
export function armSchedules(): void {
  if (!isThisProcessDesktopHost()) return;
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
