/**
 * A log pane is built from chunks, one per tool call. The pane sees a turn
 * again on every update, so chunks are matched by the call that made them,
 * not by their text: two runs can print the same lines.
 */
export interface LogChunk {
  text: string;
  /** The tool call that produced it. */
  call?: string;
  /** A held job wait: a later chunk with the same id is its newer, fuller version. */
  hold?: string;
  /** New lines read off a job's log: never a repeat of what the pane has. */
  output?: boolean;
  /** A wait with no new lines shows the log's tail, which the pane may already have. */
  tail?: boolean;
}

export function joinLogChunks(prev: string, next: string): string {
  if (!next) return prev;
  if (!prev) return next;
  const trimmed = next.replace(/^\n+/, '');
  if (!trimmed) return prev;
  if (prev.endsWith(trimmed) || prev.endsWith(next)) return prev;
  return appendLines(prev, trimmed);
}

function appendLines(prev: string, next: string): string {
  return prev.endsWith('\n') ? `${prev}${next}` : `${prev}\n${next}`;
}

/** Whether `next` is `prev` again: the same hold, or the same call with the same or grown text. */
function sameChunk(prev: LogChunk, next: LogChunk): boolean {
  if (prev.hold || next.hold) return prev.hold === next.hold;
  if (prev.call !== next.call) return false;
  return next.call ? next.text.startsWith(prev.text) : next.text === prev.text;
}

export function mergeLogChunks(prev: LogChunk[], next: LogChunk[]): LogChunk[] {
  const out = [...prev];
  for (const chunk of next) {
    const at = out.findIndex((c) => sameChunk(c, chunk));
    if (at >= 0) out[at] = chunk;
    else if (!chunk.tail || out.length === 0) out.push(chunk);
  }
  return out;
}

/**
 * The pane's text. Job output always appends. A `present_artifact` log may
 * instead restate the whole buffer, which replaces it.
 */
export function logChunkText(chunks: LogChunk[]): string {
  let text = '';
  let hasOutput = false;
  for (const chunk of chunks) {
    if (!text) text = chunk.text;
    else if (chunk.output) text = appendLines(text, chunk.text);
    else if (!hasOutput) {
      text = chunk.text.startsWith(text) ? chunk.text : joinLogChunks(text, chunk.text);
    } else {
      const restated = chunk.text === text || chunk.text.startsWith(`${text}\n`);
      text = restated ? chunk.text : appendLines(text, chunk.text);
    }
    hasOutput ||= Boolean(chunk.output);
  }
  return text;
}
