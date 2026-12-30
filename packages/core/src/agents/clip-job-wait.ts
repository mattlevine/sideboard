/**
 * Shrink a job wait's JSON for the transcript without breaking its parse: the
 * log pane rebuilds from it. No Node imports, the renderer bundles this.
 */

// eslint-disable-next-line no-control-regex
const ANSI_CODES = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** True for wait_for_job / stop_job / detached-job JSON — not wait_for_turn. */
function looksLikeJobWaitResult(rec: Record<string, unknown>): boolean {
  if (typeof rec.delta === 'string') {
    return (
      typeof rec.status === 'string' ||
      typeof rec.id === 'string' ||
      typeof rec.stillRunning === 'boolean'
    );
  }
  if (typeof rec.stopped === 'boolean') {
    return typeof rec.id === 'string' || typeof rec.status === 'string';
  }
  return rec.started === true || rec.reason === 'already-running';
}

/** Shrink wait/stop job JSON without breaking parse (log pane reads `delta`). */
export function clipJobWaitResultJson(content: string, maxChars: number): string | undefined {
  const trimmed = content.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const rec = JSON.parse(trimmed) as Record<string, unknown>;
    if (!looksLikeJobWaitResult(rec)) return undefined;
    // Color codes take six characters each once escaped, and the log pane shows
    // plain text. Over the limit, they go before any line does.
    if (content.length > maxChars) {
      for (const key of ['delta', 'progress']) {
        const text = rec[key];
        if (typeof text === 'string') rec[key] = text.replace(ANSI_CODES, '');
      }
    }
    if (typeof rec.delta === 'string' && rec.delta.length > 3_500) {
      rec.delta = `…(truncated ${rec.delta.length} chars)\n${rec.delta.slice(-3_500)}`;
    }
    if (typeof rec.progress === 'string' && rec.progress.length > 800) {
      rec.progress = rec.progress.slice(-800);
    }
    if (typeof rec.hint === 'string' && rec.hint.length > 240) {
      rec.hint = rec.hint.slice(0, 240);
    }
    let out = JSON.stringify(rec);
    if (out.length <= maxChars) return out;
    return JSON.stringify({
      stillRunning: rec.stillRunning,
      ok: rec.ok,
      failed: rec.failed,
      status: rec.status,
      id: rec.id,
      pid: rec.pid,
      fromLine: rec.fromLine,
      toLine: rec.toLine,
      phase: rec.phase,
      delta: typeof rec.delta === 'string' ? rec.delta.slice(-2_500) : '',
    });
  } catch {
    return undefined;
  }
}
