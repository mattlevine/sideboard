/**
 * A log pane is built from chunks, one per tool call. A job wait says which
 * lines of the job's log it read, so its chunk is placed by position, never by
 * its text: the same line can be printed many times.
 */
export interface LogChunk {
  text: string;
  /** The tool call that produced it. */
  call?: string;
  /** The log lines a job wait read, `from` up to `to`; unset for other text. */
  from?: number;
  to?: number;
}

/** Lines read off a job's log: never a repeat of what the pane has. */
export function isRead(chunk: Pick<LogChunk, 'from' | 'to'>): boolean {
  return (chunk.to ?? 0) > (chunk.from ?? 0);
}

export function joinLogChunks(prev: string, next: string): string {
  if (!next) return prev;
  if (!prev) return next;
  const trimmed = next.replace(/^\n+/, '');
  if (!trimmed) return prev;
  if (prev.endsWith(trimmed) || prev.endsWith(next)) return prev;
  return `${prev.endsWith('\n') ? prev : `${prev}\n`}${trimmed}`;
}

/** Whether `next` is `prev` again: the same call, and for reads from the same line. */
function sameChunk(prev: LogChunk, next: LogChunk): boolean {
  if (isRead(prev) || isRead(next)) {
    return isRead(prev) && isRead(next) && prev.call === next.call && prev.from === next.from;
  }
  if (prev.call !== next.call) return false;
  return next.call ? next.text.startsWith(prev.text) : next.text === prev.text;
}

export function mergeLogChunks(prev: LogChunk[], next: LogChunk[]): LogChunk[] {
  const out = [...prev];
  for (const chunk of next) {
    const at = out.findIndex((c) => sameChunk(c, chunk));
    if (at >= 0) {
      // A held wait's later version reaches further; an older one never shortens it.
      if ((chunk.to ?? 0) >= (out[at]!.to ?? 0)) out[at] = chunk;
      continue;
    }
    // A wait that read nothing shows the log's tail, which a placed pane has.
    const tail = chunk.to !== undefined && !isRead(chunk);
    if (!tail || !out.some((c) => c.to !== undefined)) out.push(chunk);
  }
  return out;
}

/**
 * The pane's text. A read appends. Other text (`present_artifact`, a
 * diagnostic) may restate the whole buffer, or what the pane already ends with.
 */
export function logChunkText(chunks: LogChunk[]): string {
  let text: string | undefined;
  let afterRead = false;
  for (const chunk of chunks) {
    const read = isRead(chunk);
    if (text === undefined) text = chunk.text;
    // A read's lines carry no final newline, so one that ends in one has a blank last line.
    else if (read) text = `${text}${afterRead || !text.endsWith('\n') ? '\n' : ''}${chunk.text}`;
    else text = chunk.text.startsWith(text) ? chunk.text : joinLogChunks(text, chunk.text);
    afterRead = read;
  }
  return text ?? '';
}
