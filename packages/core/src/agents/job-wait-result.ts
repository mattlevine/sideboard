/**
 * A job wait's JSON reply as a tool result: how it is shrunk for the transcript
 * (the log pane parses it), and the `earlier` field that only the agent gets.
 */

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
      phase: rec.phase,
      delta: typeof rec.delta === 'string' ? rec.delta.slice(-2_500) : '',
    });
  } catch {
    return undefined;
  }
}

/**
 * A held job wait's `earlier` lines are for the agent. `bare` is the reply as it
 * was before the field: what gets clipped, stored, and read by the log pane.
 */
export function splitJobEarlier(content: string): { bare: string; earlier?: string } {
  if (!content.includes('"earlier":')) return { bare: content };
  // A Cursor reply can carry a "Full output:" note after the JSON.
  const end = content.lastIndexOf('}') + 1;
  try {
    const rec = JSON.parse(content.slice(0, end)) as Record<string, unknown>;
    const { earlier } = rec;
    if (typeof earlier !== 'string' || !looksLikeJobWaitResult(rec)) return { bare: content };
    delete rec.earlier;
    return { bare: `${JSON.stringify(rec)}${content.slice(end)}`, earlier };
  } catch {
    return { bare: content };
  }
}

/** Put `earlier` back on a clipped reply for the agent; a summary that is not JSON stays. */
export function withJobEarlier(clipped: string, earlier: string | undefined): string {
  if (earlier === undefined) return clipped;
  try {
    return JSON.stringify({ ...(JSON.parse(clipped) as Record<string, unknown>), earlier });
  } catch {
    return clipped;
  }
}
