import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  computeNextRunAt,
  normalizeWhen,
  type ScheduleWhen,
} from './schedule-when.js';
import {
  coerceOrchestratorAgent,
  isOrchestratorCapableAgent,
  type OrchestratorAgentKind,
} from '../agents/orchestrator-capable.js';
import type { AgentKind, Autonomy, ThreadAttachment } from '../types/thread.js';
import {
  normalizeThinkingEffort,
  type ThinkingEffort,
} from '../types/thinking-effort.js';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';
import {
  caffeinateWhileSchedulesEnabled,
  updateAdvancedSettings,
} from './app-settings.js';
import { normalizeAttachments, normalizeRunList } from './schedule-task-normalize.js';
import { scheduleDisplayName, syncTicketAssignSwitch } from './ticket-assign-schedule.js';

export type {
  ScheduleWhen,
  WeekdayIndex,
} from './schedule-when.js';
export {
  WEEKDAY_LABELS,
  computeNextRunAt,
  formatScheduleWhen,
  formatWeeklyDays,
  normalizeWeekdays,
  normalizeWeeklyTime,
  parseDurationMs,
  parseWeeklyDays,
  weeklyCronExpr,
} from './schedule-when.js';

export type ScheduleCreatedBy = 'mcp' | 'cli' | 'ui';

/** Newest runs kept on the automation itself. */
export const SCHEDULE_RUN_HISTORY_LIMIT = 10;


export const TICKET_ASSIGN_OFF_ERROR =
  'Settings → Advanced → When a ticket is assigned to me is off.';

/** One fire. `error` is set when that fire failed. A sleeping Mac does not write a row. */
export interface ScheduleRunRecord {
  at: string;
  threadId: string | null;
  error?: string;
}

/**
 * A fire that has claimed its occurrence and not yet recorded a result. Written
 * before the slow work starts, with `nextRunAt` already advanced, so a crash or
 * relaunch mid-start never fires the same occurrence again.
 */
export interface ScheduleRunClaim {
  at: string;
  /** Process doing the fire. A dead pid means the fire was interrupted. */
  pid: number;
  /** Fresh chat the fire opened, once it exists. Removed if the prompt never sent. */
  threadId: string | null;
}

export interface ScheduledTask {
  id: string;
  name: string;
  prompt: string;
  enabled: boolean;
  when: ScheduleWhen;
  /** Existing chat. Null = a new Global chat on each fire. Removed when that chat is archived. */
  threadId: string | null;
  agent: OrchestratorAgentKind | null;
  model: string | null;
  /**
   * Composer choices for the run. Null means "leave the chat / account default"
   * so older jobs do not reset a target chat.
   */
  effort: ThinkingEffort | null;
  fast: boolean | null;
  planMode: boolean | null;
  autonomy: Autonomy | null;
  /** Files, issues, and workspace links staged on the prompt. */
  attachments: ThreadAttachment[];
  /**
   * When a fresh chat is opened for this job, archive it after the run.
   * False leaves the chat in the sidebar so the person can keep talking
   * (a morning start-my-day run). Omitted on older jobs means true.
   */
  archiveChat: boolean;
  nextRunAt: string;
  lastRunAt: string | null;
  lastThreadId: string | null;
  lastError: string | null;
  /** Newest first. Capped at {@link SCHEDULE_RUN_HISTORY_LIMIT}. */
  runs: ScheduleRunRecord[];
  /** Set while a fire is starting. Absent on older files. */
  pendingRun?: ScheduleRunClaim | null;
  createdBy: ScheduleCreatedBy;
  createdAt: string;
  updatedAt: string;
}

export interface CreateScheduledTaskInput {
  name?: string;
  prompt: string;
  when: ScheduleWhen;
  threadId?: string | null;
  agent?: AgentKind | null;
  model?: string | null;
  effort?: ThinkingEffort | null;
  fast?: boolean | null;
  planMode?: boolean | null;
  autonomy?: Autonomy | null;
  attachments?: ThreadAttachment[];
  /** Default true. False leaves a new chat open after the run. */
  archiveChat?: boolean;
  enabled?: boolean;
  createdBy: ScheduleCreatedBy;
}

export type UpdateScheduledTaskPatch = Partial<
  Pick<
    ScheduledTask,
    | 'name'
    | 'prompt'
    | 'enabled'
    | 'when'
    | 'threadId'
    | 'agent'
    | 'model'
    | 'effort'
    | 'fast'
    | 'planMode'
    | 'autonomy'
    | 'attachments'
    | 'archiveChat'
  >
>;

export function schedulesPath(): string {
  return join(appDataDir(), 'schedules.json');
}

export function defaultScheduleName(prompt: string): string {
  const line = prompt.trim().split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (!line) return 'Untitled automation';
  return line.length > 60 ? `${line.slice(0, 57).trimEnd()}…` : line;
}

/**
 * `self` → this chat: orchestration env first, then SIDEBOARD_THREAD_ID
 * (worktree). Empty / missing → null (new Global chat).
 */
export function resolveScheduleThreadId(
  raw: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const value = raw?.trim() || '';
  if (!value) return null;
  if (value.toLowerCase() === 'self') {
    return (
      env.SIDEBOARD_ORCHESTRATOR_THREAD_ID?.trim() ||
      env.SIDEBOARD_THREAD_ID?.trim() ||
      null
    );
  }
  return value;
}

function nowIso(d: Date = new Date()): string {
  return d.toISOString();
}

function normalizeOptionalBool(raw: unknown): boolean | null {
  if (raw === true || raw === false) return raw;
  return null;
}

function normalizeAutonomy(raw: unknown): Autonomy | null {
  return raw === 'default' || raw === 'full' ? raw : null;
}

/**
 * Prefer the stored log. Older files only have lastRunAt / lastThreadId /
 * lastError, so that single fire becomes the first run until the next write.
 */
function runsFromStored(raw: {
  runs?: unknown;
  lastRunAt?: string | null;
  lastThreadId?: string | null;
  lastError?: string | null;
}): ScheduleRunRecord[] {
  if (Array.isArray(raw.runs)) return normalizeRunList(raw.runs, SCHEDULE_RUN_HISTORY_LIMIT);
  if (typeof raw.lastRunAt === 'string' && raw.lastRunAt.trim()) {
    const one: ScheduleRunRecord = {
      at: raw.lastRunAt,
      threadId: raw.lastThreadId?.trim() || null,
    };
    if (typeof raw.lastError === 'string' && raw.lastError.trim()) one.error = raw.lastError;
    return [one];
  }
  return [];
}

function normalizeClaim(raw: unknown): ScheduleRunClaim | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Partial<ScheduleRunClaim>;
  if (typeof row.at !== 'string' || Number.isNaN(new Date(row.at).getTime())) return null;
  if (typeof row.pid !== 'number' || !Number.isInteger(row.pid) || row.pid <= 0) return null;
  return {
    at: row.at,
    pid: row.pid,
    threadId: typeof row.threadId === 'string' && row.threadId.trim() ? row.threadId.trim() : null,
  };
}

function normalizeTask(raw: ScheduledTask): ScheduledTask {
  const when = normalizeWhen(raw.when);
  const agent =
    raw.agent && isOrchestratorCapableAgent(raw.agent)
      ? raw.agent
      : null;
  return {
    id: raw.id,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : defaultScheduleName(raw.prompt),
    prompt: String(raw.prompt ?? ''),
    enabled: Boolean(raw.enabled),
    when,
    threadId: raw.threadId?.trim() || null,
    agent,
    model: raw.model?.trim() || null,
    effort: normalizeThinkingEffort(raw.effort),
    fast: normalizeOptionalBool(raw.fast),
    planMode: normalizeOptionalBool(raw.planMode),
    autonomy: normalizeAutonomy(raw.autonomy),
    attachments: normalizeAttachments(raw.attachments),
    archiveChat: raw.archiveChat !== false,
    nextRunAt: raw.nextRunAt,
    lastRunAt: raw.lastRunAt ?? null,
    lastThreadId: raw.lastThreadId ?? null,
    lastError: raw.lastError ?? null,
    runs: runsFromStored(raw),
    pendingRun: normalizeClaim(raw.pendingRun),
    createdBy:
      raw.createdBy === 'mcp' || raw.createdBy === 'cli' || raw.createdBy === 'ui'
        ? raw.createdBy
        : 'ui',
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

function readAll(): ScheduledTask[] {
  const path = schedulesPath();
  if (!existsSync(path)) return [];
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((row) => {
        try {
          return normalizeTask(row as ScheduledTask);
        } catch {
          return null;
        }
      })
      .filter((row): row is ScheduledTask =>
        Boolean(row?.id && (row.prompt || row.when?.kind === 'ticket-assigned')),
      );
  } catch {
    return [];
  }
}

function writeAll(rows: ScheduledTask[]): void {
  writePrivateFile(schedulesPath(), `${JSON.stringify(rows, null, 2)}\n`);
}

function buildTask(input: CreateScheduledTaskInput, now: Date): ScheduledTask {
  const prompt = input.prompt.trim();
  const when = normalizeWhen(input.when);
  if (!prompt && when.kind !== 'ticket-assigned') throw new Error('Schedule prompt is required');
  // Ticket polls check immediately. Later fires wait one interval.
  const nextRunAt =
    when.kind === 'ticket-assigned' ? nowIso(now) : computeNextRunAt(when, now).toISOString();
  const ts = nowIso(now);
  const agent = input.agent
    ? coerceOrchestratorAgent(input.agent)
    : null;
  return {
    id: randomUUID(),
    name: scheduleDisplayName(input.name, prompt, when, defaultScheduleName),
    prompt,
    enabled: input.enabled !== false,
    when,
    threadId: input.threadId?.trim() || null,
    agent,
    model: input.model?.trim() || null,
    effort: input.effort != null ? normalizeThinkingEffort(input.effort) : null,
    fast: normalizeOptionalBool(input.fast),
    planMode: normalizeOptionalBool(input.planMode),
    autonomy: normalizeAutonomy(input.autonomy),
    attachments: normalizeAttachments(input.attachments),
    archiveChat: input.archiveChat !== false,
    nextRunAt,
    lastRunAt: null,
    lastThreadId: null,
    lastError: null,
    runs: [],
    pendingRun: null,
    createdBy: input.createdBy,
    createdAt: ts,
    updatedAt: ts,
  };
}

export function listSchedules(): ScheduledTask[] {
  return readAll().sort((a, b) => a.nextRunAt.localeCompare(b.nextRunAt));
}

/** True when at least one schedule is enabled (desktop caffeinate source). */
export function hasEnabledSchedules(): boolean {
  return listSchedules().some((row) => row.enabled);
}

/** Enabled job whose next tick is still in the future. */
export function scheduleNeedsCaffeinate(
  task: Pick<ScheduledTask, 'enabled' | 'nextRunAt'> & { when?: ScheduleWhen },
  now: Date = new Date(),
): boolean {
  if (!task.enabled) return false;
  if (task.when?.kind === 'ticket-assigned') return true;
  const at = new Date(task.nextRunAt);
  if (Number.isNaN(at.getTime())) return false;
  return at.getTime() > now.getTime();
}

/** Creating/enabling a future job turns on Settings → Advanced → Caffeinate while automations are enabled. */
function ensureCaffeinateForFutureSchedule(task: ScheduledTask): void {
  if (!scheduleNeedsCaffeinate(task)) return;
  if (caffeinateWhileSchedulesEnabled()) return;
  updateAdvancedSettings({ caffeinateWhileSchedules: true });
}

export function getSchedule(id: string): ScheduledTask | null {
  const key = id.trim();
  if (!key) return null;
  return (
    readAll().find(
      (row) => row.id === key || row.id.startsWith(key) && key.length >= 8,
    ) ?? null
  );
}

export function createSchedule(input: CreateScheduledTaskInput): ScheduledTask {
  const task = buildTask(input, new Date());
  const rows = readAll();
  rows.push(task);
  writeAll(rows);
  ensureCaffeinateForFutureSchedule(task);
  syncTicketAssignSwitch(rows);
  return task;
}

export function updateSchedule(
  id: string,
  patch: UpdateScheduledTaskPatch,
): ScheduledTask {
  const rows = readAll();
  const idx = rows.findIndex((row) => row.id === id || (id.length >= 8 && row.id.startsWith(id)));
  if (idx < 0) throw new Error(`Automation not found: ${id}`);
  const prev = rows[idx];
  const when = patch.when ? normalizeWhen(patch.when) : prev.when;
  const prompt = patch.prompt !== undefined ? patch.prompt.trim() : prev.prompt;
  if (!prompt && when.kind !== 'ticket-assigned') throw new Error('Schedule prompt is required');
  const whenChanged = patch.when !== undefined;
  const enablingTicketAssign =
    when.kind === 'ticket-assigned' && patch.enabled === true && !prev.enabled;
  const next: ScheduledTask = {
    ...prev,
    name:
      patch.name !== undefined
        ? scheduleDisplayName(patch.name, prompt, when, defaultScheduleName)
        : prev.name,
    prompt,
    enabled: patch.enabled ?? prev.enabled,
    when,
    threadId:
      patch.threadId !== undefined ? patch.threadId?.trim() || null : prev.threadId,
    agent:
      patch.agent !== undefined
        ? patch.agent
          ? coerceOrchestratorAgent(patch.agent)
          : null
        : prev.agent,
    model:
      patch.model !== undefined ? patch.model?.trim() || null : prev.model,
    effort:
      patch.effort !== undefined ? normalizeThinkingEffort(patch.effort) : prev.effort,
    fast: patch.fast !== undefined ? normalizeOptionalBool(patch.fast) : prev.fast,
    planMode:
      patch.planMode !== undefined
        ? normalizeOptionalBool(patch.planMode)
        : prev.planMode,
    autonomy:
      patch.autonomy !== undefined
        ? normalizeAutonomy(patch.autonomy)
        : prev.autonomy,
    attachments:
      patch.attachments !== undefined
        ? normalizeAttachments(patch.attachments)
        : prev.attachments,
    archiveChat:
      patch.archiveChat !== undefined ? patch.archiveChat !== false : prev.archiveChat,
    nextRunAt: whenChanged
      ? computeNextRunAt(when).toISOString()
      : enablingTicketAssign
        ? nowIso()
        : prev.nextRunAt,
    lastError: whenChanged ? null : prev.lastError,
    updatedAt: nowIso(),
  };
  rows[idx] = next;
  writeAll(rows);
  ensureCaffeinateForFutureSchedule(next);
  syncTicketAssignSwitch(rows);
  return next;
}

/** Drop automations that continue this chat. Global jobs (no chat) stay. */
export function deleteSchedulesForThread(threadId: string): void {
  const id = threadId.trim();
  if (!id) return;
  const rows = readAll();
  const next = rows.filter((row) => row.threadId !== id);
  if (next.length === rows.length) return;
  writeAll(next);
}

export function deleteSchedule(id: string): void {
  const rows = readAll();
  const next = rows.filter(
    (row) => row.id !== id && !(id.length >= 8 && row.id.startsWith(id)),
  );
  if (next.length === rows.length) throw new Error(`Automation not found: ${id}`);
  writeAll(next);
  syncTicketAssignSwitch(next);
}

/** Move the next check forward without writing a run row. */
export function postponeSchedule(id: string, at: Date = new Date()): ScheduledTask {
  const rows = readAll();
  const idx = rows.findIndex((row) => row.id === id);
  if (idx < 0) throw new Error(`Automation not found: ${id}`);
  const prev = rows[idx];
  const next: ScheduledTask = {
    ...prev,
    nextRunAt: computeNextRunAt(prev.when, at).toISOString(),
    pendingRun: null,
    updatedAt: nowIso(at),
  };
  rows[idx] = next;
  writeAll(rows);
  return next;
}

export function recordScheduleRun(
  id: string,
  result: {
    lastThreadId?: string | null;
    lastError?: string | null;
    firedAt?: Date;
  },
): ScheduledTask {
  const rows = readAll();
  const idx = rows.findIndex((row) => row.id === id);
  if (idx < 0) throw new Error(`Automation not found: ${id}`);
  const prev = rows[idx];
  const firedAt = result.firedAt ?? new Date();
  const at = nowIso(firedAt);
  const threadId =
    result.lastThreadId !== undefined ? result.lastThreadId?.trim() || null : null;
  const entry: ScheduleRunRecord = { at, threadId };
  if (result.lastError?.trim()) entry.error = result.lastError;
  const next: ScheduledTask = {
    ...prev,
    enabled: prev.when.kind === 'once' ? false : prev.enabled,
    nextRunAt:
      prev.when.kind === 'once'
        ? prev.nextRunAt
        : computeNextRunAt(prev.when, firedAt).toISOString(),
    lastRunAt: at,
    lastThreadId:
      result.lastThreadId !== undefined ? result.lastThreadId : prev.lastThreadId,
    lastError: result.lastError ?? null,
    runs: [entry, ...prev.runs].slice(0, SCHEDULE_RUN_HISTORY_LIMIT),
    pendingRun: null,
    updatedAt: at,
  };
  rows[idx] = next;
  writeAll(rows);
  return next;
}

/**
 * Claim the due occurrence before any slow work: advance `nextRunAt` (a one-shot
 * turns off) and stamp {@link ScheduleRunClaim}. `recordScheduleRun` with the same
 * `firedAt` lands on the same next run and clears the claim.
 */
export function claimScheduleRun(
  id: string,
  at: Date = new Date(),
  pid: number = process.pid,
): ScheduledTask {
  const rows = readAll();
  const idx = rows.findIndex((row) => row.id === id);
  if (idx < 0) throw new Error(`Automation not found: ${id}`);
  const prev = rows[idx];
  const next: ScheduledTask = {
    ...prev,
    enabled: prev.when.kind === 'once' ? false : prev.enabled,
    nextRunAt:
      prev.when.kind === 'once' ? prev.nextRunAt : computeNextRunAt(prev.when, at).toISOString(),
    pendingRun: { at: nowIso(at), pid, threadId: null },
    updatedAt: nowIso(at),
  };
  rows[idx] = next;
  writeAll(rows);
  return next;
}

/** Remember the fresh chat a claimed fire opened, so a crash can clean it up. */
export function noteScheduleRunChat(id: string, threadId: string): void {
  const rows = readAll();
  const idx = rows.findIndex((row) => row.id === id);
  const prev = idx >= 0 ? rows[idx] : null;
  if (!prev?.pendingRun) return;
  rows[idx] = { ...prev, pendingRun: { ...prev.pendingRun, threadId } };
  writeAll(rows);
}

/** Drop a claim no result cleared (the job was deleted, or a path wrote no run). */
export function releaseScheduleClaim(id: string, pid: number = process.pid): void {
  const rows = readAll();
  const idx = rows.findIndex((row) => row.id === id);
  const prev = idx >= 0 ? rows[idx] : null;
  if (!prev?.pendingRun || prev.pendingRun.pid !== pid) return;
  rows[idx] = { ...prev, pendingRun: null };
  writeAll(rows);
}
