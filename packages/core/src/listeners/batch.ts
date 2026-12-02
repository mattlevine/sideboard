/**
 * Agent-writable batch window beside `.sideboard/listeners/<id>/run`.
 * File name matches LISTENER_BATCH in discover.ts.
 *
 * Body is one duration on the first non-empty line, the same shape as a
 * schedule `every` (`30s`, `15m`, `1h`, `1d`). The host buffers kept lines and
 * delivers one wake per window. Missing/invalid file = one wake per kept line.
 */
import { parseDurationMs } from '../store/schedule-when.js';

/** Shortest window the host honors from a file (avoid a busy timer). */
export const MIN_LISTENER_BATCH_MS = 1_000;

/** Lines shown in one batched wake. Older lines past this are counted, not shown. */
export const MAX_BATCH_LINES_PER_WAKE = 25;

/** Parse batch file body into a window in ms. Invalid/empty → null (per-line). */
export function parseListenerBatch(raw: string | null | undefined): number | null {
  if (raw == null) return null;
  const first = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!first) return null;
  const ms = parseDurationMs(first);
  if (ms == null || !Number.isFinite(ms) || ms < MIN_LISTENER_BATCH_MS) return null;
  return ms;
}

/** `3600000` → `1h`; picks the largest whole unit. */
export function formatListenerBatchWindow(ms: number): string {
  const units: Array<[string, number]> = [
    ['d', 86_400_000],
    ['h', 3_600_000],
    ['m', 60_000],
    ['s', 1_000],
  ];
  for (const [unit, size] of units) {
    if (ms >= size && ms % size === 0) return `${ms / size}${unit}`;
  }
  return `${Math.max(1, Math.round(ms / 1_000))}s`;
}

/**
 * Kept lines waiting for the window to close. Holds at most
 * MAX_BATCH_LINES_PER_WAKE (newest win); older overflow is counted in omitted.
 */
export type ListenerBatchBuffer = {
  lines: string[];
  omitted: number;
};

export function emptyListenerBatchBuffer(): ListenerBatchBuffer {
  return { lines: [], omitted: 0 };
}

/** Append kept lines, dropping the oldest past the cap into omitted. */
export function pushListenerBatchLines(
  buffer: ListenerBatchBuffer,
  lines: string[],
  omitted = 0,
): void {
  buffer.lines.push(...lines);
  buffer.omitted += omitted;
  const over = buffer.lines.length - MAX_BATCH_LINES_PER_WAKE;
  if (over > 0) {
    buffer.lines.splice(0, over);
    buffer.omitted += over;
  }
}

/** Lines plus omitted — what Settings shows as buffered. */
export function listenerBatchCount(buffer: ListenerBatchBuffer | null | undefined): number {
  if (!buffer) return 0;
  return buffer.lines.length + buffer.omitted;
}
