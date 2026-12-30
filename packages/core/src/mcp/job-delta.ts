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

const uncappedDeltas = new WeakMap<object, string[]>();

/** A wait result whose `delta` is `lines`, its new log lines, capped. */
export function jobResultWithDelta(
  result: Omit<WaitForJobResult, 'delta'>,
  lines: string[],
): WaitForJobResult {
  const full = { ...result, delta: capJobLogDelta(lines.join('\n')) };
  uncappedDeltas.set(full, lines);
  return full;
}

/** Every line a result read. An empty `delta` is still a line when its range says so. */
function linesOf(result: WaitForJobResult): string[] {
  const read = (result.toLine ?? 0) > (result.fromLine ?? 0);
  return uncappedDeltas.get(result) ?? (result.delta || read ? result.delta.split('\n') : []);
}

/**
 * `next`, with every new line read since `soFar` began. Each read moves the
 * job's cursor, so a slice of a held wait alone has only its own.
 */
export function collectHeldJobResult(
  soFar: WaitForJobResult | undefined,
  next: WaitForJobResult,
): WaitForJobResult {
  if (!soFar) return next;
  const fromLine = soFar.fromLine ?? next.fromLine;
  const toLine = next.toLine ?? soFar.toLine;
  return jobResultWithDelta(
    { ...next, ...(fromLine === undefined ? {} : { fromLine, toLine }) },
    [...linesOf(soFar), ...linesOf(next)],
  );
}
