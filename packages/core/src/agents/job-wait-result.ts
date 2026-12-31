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

/** A held wait's own reply carries the job's whole state. Only that may carry `earlier`. */
function isHeldWaitReply(rec: Record<string, unknown>): boolean {
  return (
    ['stillRunning', 'ok', 'failed'].every((key) => typeof rec[key] === 'boolean') &&
    ['status', 'id', 'delta'].every((key) => typeof rec[key] === 'string')
  );
}

/** A capped job delta stays under this with its headers; a longer `earlier` is cut. */
const EARLIER_MAX_CHARS = 4_100;

export function boundJobEarlier(earlier: string): string {
  return earlier.length > EARLIER_MAX_CHARS
    ? `…(truncated ${earlier.length} chars)\n${earlier.slice(-4_000)}`
    : earlier;
}

/** `earlier` goes right before `delta`, so a reply reads in the order the job printed. */
export function withEarlierFirst<T extends object>(reply: T, earlier: string): T & { earlier: string } {
  const entries: [string, unknown][] = Object.entries(reply).filter(([key]) => key !== 'earlier');
  const at = entries.findIndex(([key]) => key === 'delta');
  entries.splice(at < 0 ? entries.length : at, 0, ['earlier', earlier]);
  return Object.fromEntries(entries) as T & { earlier: string };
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
    if (typeof earlier !== 'string' || !isHeldWaitReply(rec)) return { bare: content };
    delete rec.earlier;
    return { bare: `${JSON.stringify(rec)}${content.slice(end)}`, earlier };
  } catch {
    return { bare: content };
  }
}

/** Put `earlier` back on a clipped reply for the agent, bounded; a summary that is not JSON stays. */
export function withJobEarlier(clipped: string, earlier: string | undefined): string {
  if (earlier === undefined) return clipped;
  try {
    return JSON.stringify(withEarlierFirst(JSON.parse(clipped) as object, boundJobEarlier(earlier)));
  } catch {
    return clipped;
  }
}
