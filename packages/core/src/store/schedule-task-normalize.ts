import type { Autonomy, ThreadAttachment } from '../types/thread.js';
import type { ScheduleRunClaim, ScheduleRunOpen, ScheduleRunRecord } from './schedule-types.js';

const ATTACHMENT_KINDS = new Set<ThreadAttachment['kind']>([
  'transcript',
  'file',
  'issue',
  'workspace',
  'diff-comment',
  'code-ref',
]);

export function normalizeAttachments(raw: unknown): ThreadAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: ThreadAttachment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as ThreadAttachment;
    if (typeof row.id !== 'string' || !row.id.trim()) continue;
    if (typeof row.name !== 'string' || !row.name) continue;
    if (typeof row.content !== 'string') continue;
    if (!ATTACHMENT_KINDS.has(row.kind)) continue;
    const next: ThreadAttachment = {
      id: row.id,
      name: row.name,
      kind: row.kind,
      content: row.content,
    };
    if (typeof row.path === 'string' && row.path) next.path = row.path;
    if (typeof row.previewDataUrl === 'string' && row.previewDataUrl) {
      next.previewDataUrl = row.previewDataUrl;
    }
    out.push(next);
  }
  return out;
}

/** The newest `limit` finished runs. One still running is always kept, or its result would be lost. */
export function capRuns(runs: ScheduleRunRecord[], limit: number): ScheduleRunRecord[] {
  let finished = 0;
  return runs.filter((run) => run.running || ++finished <= limit);
}

export function normalizeRunList(raw: unknown, limit: number): ScheduleRunRecord[] {
  if (!Array.isArray(raw)) return [];
  const out: ScheduleRunRecord[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const row = item as { at?: unknown; threadId?: unknown; error?: unknown; promptSent?: unknown; running?: unknown; cloud?: unknown };
    if (typeof row.at !== 'string' || !row.at.trim()) continue;
    const next: ScheduleRunRecord = {
      at: row.at,
      threadId:
        typeof row.threadId === 'string' && row.threadId.trim() ? row.threadId.trim() : null,
    };
    if (typeof row.error === 'string' && row.error.trim()) next.error = row.error;
    if (row.promptSent === true) next.promptSent = true;
    if (row.cloud === true) next.cloud = true;
    const running = normalizeOpenRun(row.running);
    if (running) next.running = running;
    out.push(next);
  }
  return capRuns(out, limit);
}

function normalizeOpenRun(raw: unknown): ScheduleRunOpen | null {
  const row = raw as Partial<ScheduleRunOpen> | null | undefined;
  if (!row || typeof row.pid !== 'number' || typeof row.sent !== 'string') return null;
  return {
    pid: row.pid,
    sent: row.sent,
    ...(typeof row.since === 'string' ? { since: row.since } : {}),
    ...(typeof row.from === 'string' ? { from: row.from } : {}),
    ...(row.selfArchived === true ? { selfArchived: true } : {}),
    ...(row.edited === true ? { edited: true } : {}),
  };
}

export function normalizeOptionalBool(raw: unknown): boolean | null {
  if (raw === true || raw === false) return raw;
  return null;
}

export function normalizeAutonomy(raw: unknown): Autonomy | null {
  return raw === 'default' || raw === 'full' ? raw : null;
}

/**
 * Prefer the stored log. Older files only have lastRunAt / lastThreadId /
 * lastError, so that single fire becomes the first run until the next write.
 */
export function runsFromStored(
  raw: {
    runs?: unknown;
    lastRunAt?: string | null;
    lastThreadId?: string | null;
    lastError?: string | null;
  },
  limit: number,
): ScheduleRunRecord[] {
  if (Array.isArray(raw.runs)) return normalizeRunList(raw.runs, limit);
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

export function normalizeClaim(raw: unknown): ScheduleRunClaim | null {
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
