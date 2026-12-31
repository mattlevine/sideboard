import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import {
  computeNextRunAt,
  normalizeWhen,
  type ScheduleWhen,
} from './schedule-when.js';
import {
  coerceOrchestratorAgent,
  isOrchestratorCapableAgent,
} from '../agents/orchestrator-capable.js';
import {
  normalizeThinkingEffort,
} from '../types/thinking-effort.js';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';
import {
  caffeinateWhileSchedulesEnabled,
  updateAdvancedSettings,
} from './app-settings.js';
import {
  normalizeAttachments,
  capRuns,
  normalizeAutonomy,
  normalizeClaim,
  normalizeOptionalBool,
  runsFromStored,
} from './schedule-task-normalize.js';
import { scheduleDisplayName, syncTicketAssignSwitch } from './ticket-assign-schedule.js';
import { scheduleProjectFor } from './schedule-project.js';
import type {
  CreateScheduledTaskInput,
  ScheduleRunOpen,
  ScheduleRunRecord,
  ScheduledTask,
  UpdateScheduledTaskPatch,
} from './schedule-types.js';

export type * from './schedule-types.js';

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

/** Newest runs kept on the automation itself. */
export const SCHEDULE_RUN_HISTORY_LIMIT = 10;

export const TICKET_ASSIGN_OFF_ERROR =
  'Settings → Advanced → When a ticket is assigned to me is off.';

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
    projectPath: raw.projectPath?.trim() || null,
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
    runs: runsFromStored(raw, SCHEDULE_RUN_HISTORY_LIMIT),
    pendingRun: normalizeClaim(raw.pendingRun),
    createdBy:
      raw.createdBy === 'mcp' || raw.createdBy === 'cli' || raw.createdBy === 'ui'
        ? raw.createdBy
        : 'ui',
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
  };
}

/** `whole`: throws where the file, or a row of it, cannot be read, rather than leave it out. */
function readRows(whole: boolean): ScheduledTask[] {
  const path = schedulesPath();
  if (!existsSync(path)) return [];
  const unreadable = () => new Error('Your automations file can’t be read whole, so nothing is changed');
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    if (whole) throw unreadable();
    return [];
  }
  if (!Array.isArray(parsed)) {
    if (whole) throw unreadable();
    return [];
  }
  return parsed.flatMap((raw) => {
    try {
      const row = normalizeTask(raw as ScheduledTask);
      if (row.id && (row.prompt || row.when.kind === 'ticket-assigned')) return [row];
    } catch {
      // Judged below.
    }
    if (whole) throw unreadable();
    return [];
  });
}

export function readAll(): ScheduledTask[] {
  return readRows(false);
}

/** Throws when the file cannot be read whole, so a caller never takes that for "deleted". */
export function listSchedulesStrict(): ScheduledTask[] {
  return readRows(true);
}

/** Replaced in one step: another process never reads half of it. */
export function writeAll(rows: ScheduledTask[]): void {
  const path = schedulesPath();
  const tmp = `${path}.${process.pid}.tmp`;
  writePrivateFile(tmp, `${JSON.stringify(rows, null, 2)}\n`);
  renameSync(tmp, path);
}

/** Read-modify-write one row by exact id. `edit` returns null to leave it. Null when the id is gone. */
export function editScheduleRow(
  id: string,
  edit: (prev: ScheduledTask) => ScheduledTask | null,
): ScheduledTask | null {
  const rows = readAll();
  const idx = rows.findIndex((row) => row.id === id);
  if (idx < 0) return null;
  const next = edit(rows[idx]);
  if (!next) return rows[idx];
  rows[idx] = next;
  writeAll(rows);
  return next;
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
    projectPath: scheduleProjectFor({ when, threadId: input.threadId }, input.projectPath, null),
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
  const threadId = patch.threadId !== undefined ? patch.threadId?.trim() || null : prev.threadId;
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
    threadId,
    projectPath: scheduleProjectFor({ when, threadId }, patch.projectPath, prev.projectPath),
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

/**
 * A chat was archived. Archived by its own turn (the archiving process has that
 * chat's id), its open runs say so first: the turn did its work (schedule-outcome.ts).
 */
export function scheduleChatArchived(threadId: string): void {
  if (process.env.SIDEBOARD_THREAD_ID?.trim() === threadId) {
    for (const task of readAll()) {
      if (!task.runs.some((r) => r.running && r.threadId === threadId)) continue;
      editScheduleRow(task.id, (prev) => ({
        ...prev,
        runs: prev.runs.map((r) =>
          r.running && r.threadId === threadId ? { ...r, running: { ...r.running, selfArchived: true } } : r,
        ),
      }));
    }
  }
  deleteSchedulesForThread(threadId);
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

/**
 * A run the person's cloud made, in the history where it happened. It moves no
 * timer and says nothing of this Mac's last run.
 */
export function addCloudRun(id: string, run: { at: string; threadId: string; error?: string }): void {
  editScheduleRow(id, (prev) => {
    if (prev.runs.some((r) => r.threadId === run.threadId)) return null;
    const entry: ScheduleRunRecord = { at: run.at, threadId: run.threadId, ...(run.error ? { error: run.error } : {}), cloud: true };
    const runs = [entry, ...prev.runs].sort((a, b) => Number(Boolean(b.running)) - Number(Boolean(a.running)) || b.at.localeCompare(a.at));
    return { ...prev, runs: capRuns(runs, SCHEDULE_RUN_HISTORY_LIMIT) };
  });
}

export function recordScheduleRun(
  id: string,
  result: {
    lastThreadId?: string | null;
    lastError?: string | null;
    firedAt?: Date;
    /** Its turn has not ended: the result is written later. */
    running?: ScheduleRunOpen;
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
  if (result.running) entry.running = result.running;
  const next: ScheduledTask = {
    ...prev,
    enabled: prev.when.kind === 'once' ? false : prev.enabled,
    // A claimed run keeps the claim's next run (see claimScheduleRun): recomputing
    // from `firedAt` could pull it back to the occurrence a due timer just fired.
    // A ticket-assigned poll has no occurrence: it waits a full poll from now.
    nextRunAt:
      prev.when.kind === 'once' || (prev.pendingRun && prev.when.kind !== 'ticket-assigned')
        ? prev.nextRunAt
        : computeNextRunAt(prev.when, firedAt).toISOString(),
    lastRunAt: at,
    lastThreadId:
      result.lastThreadId !== undefined ? result.lastThreadId : prev.lastThreadId,
    lastError: result.lastError ?? null,
    runs: capRuns([entry, ...prev.runs], SCHEDULE_RUN_HISTORY_LIMIT),
    pendingRun: null,
    updatedAt: at,
  };
  rows[idx] = next;
  writeAll(rows);
  return next;
}
