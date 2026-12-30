/**
 * A job wait's `delta`: the log lines it read, capped. A held wait reads in
 * slices, so it also keeps the lines uncapped to cap the whole hold once.
 */
import type { WaitForJobResult } from './wait-for-job.js';

/** Keep wait JSON under the 8k tool-result store cap so the log pane can parse `delta`. */
export const MAX_JOB_DELTA_LINES = 80;
export const MAX_JOB_DELTA_CHARS = 4_000;

const GH_WATCH_REFRESH = 'Refreshing run status every 3 seconds.';

/** Drop repeated `gh run watch` TTY frames; keep the latest checklist. */
export function collapseGhRunWatchLog(text: string): string {
  if (!text.includes(GH_WATCH_REFRESH)) return text;
  const frames = text.split(/(?=Refreshing run status every 3 seconds\.)/);
  const watchFrames = frames.filter((f) => f.includes(GH_WATCH_REFRESH));
  if (watchFrames.length <= 1) return text;
  const prefix = frames[0]?.includes(GH_WATCH_REFRESH) ? '' : (frames[0] ?? '');
  const last = watchFrames[watchFrames.length - 1] ?? '';
  const omitted = watchFrames.length - 1;
  const note = `(${omitted} identical gh run watch refresh${omitted === 1 ? '' : 'es'} omitted)\n`;
  return [prefix.trimEnd(), note, last.trimStart()].filter(Boolean).join('\n');
}

export function capJobLogDelta(text: string): string {
  const collapsed = collapseGhRunWatchLog(text);
  const lines = collapsed.split('\n');
  let out =
    lines.length > MAX_JOB_DELTA_LINES
      ? `…(${lines.length - MAX_JOB_DELTA_LINES} earlier lines omitted)\n${lines.slice(-MAX_JOB_DELTA_LINES).join('\n')}`
      : collapsed;
  if (out.length > MAX_JOB_DELTA_CHARS) {
    out = `…(truncated ${out.length} chars)\n${out.slice(-MAX_JOB_DELTA_CHARS)}`;
  }
  return out;
}

const uncappedDeltas = new WeakMap<WaitForJobResult, string>();

/** A wait result whose `delta` is `text`, its new log lines, capped. */
export function jobResultWithDelta(
  result: Omit<WaitForJobResult, 'delta'>,
  text: string,
): WaitForJobResult {
  const full = { ...result, delta: capJobLogDelta(text) };
  uncappedDeltas.set(full, text);
  return full;
}

/**
 * One slice of a held wait: `next`, with every new line the hold has read so
 * far. Each read moves the job's cursor, so a slice alone has only its own.
 */
export function collectHeldJobResult(
  soFar: WaitForJobResult | undefined,
  next: WaitForJobResult,
  holdId: string,
): WaitForJobResult {
  const text = [soFar, next]
    .map((r) => (r ? (uncappedDeltas.get(r) ?? r.delta) : ''))
    .filter(Boolean)
    .join('\n');
  return jobResultWithDelta({ ...next, holdId }, text);
}
