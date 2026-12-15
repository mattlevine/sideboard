/**
 * The parts of MCP's JSON-RPC the broker reads (docs/system/self-hosted-cloud.md
 * §2.6): `tools/list` results, in a JSON body or in a server-sent event
 * stream, so a tool a server's list denies never reaches the agent.
 *
 * A result is recognized by its shape, not by remembering request ids: a
 * resumed GET stream (`Last-Event-ID`) can replay a `tools/list` answer the
 * proxy never saw asked for, and it is edited the same way.
 */
import { Readable } from 'node:stream';

/** One entry of a `tools/list` result, as the MCP spec shapes it. */
export type McpToolEntry = {
  name: string;
  inputSchema: Record<string, unknown>;
  annotations?: { destructiveHint?: unknown; readOnlyHint?: unknown; [key: string]: unknown };
  [key: string]: unknown;
};

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function isToolEntry(v: unknown): v is McpToolEntry {
  return isObject(v) && typeof v.name === 'string' && isObject(v.inputSchema);
}

/** A JSON-RPC response carrying a `tools/list` result. */
function isToolsListResponse(msg: unknown): msg is { result: { tools: McpToolEntry[] } } {
  if (!isObject(msg) || !isObject(msg.result) || !('id' in msg)) return false;
  const tools = msg.result.tools;
  return Array.isArray(tools) && tools.every(isToolEntry);
}

/**
 * Edit every `tools/list` result in a parsed JSON-RPC message or batch.
 * Returns the edited message, or `undefined` when there was none.
 */
export function editToolsListResults(parsed: unknown, edit: (tools: McpToolEntry[]) => McpToolEntry[]): unknown {
  const one = (msg: unknown): { changed: boolean; value: unknown } => {
    if (!isToolsListResponse(msg)) return { changed: false, value: msg };
    return { changed: true, value: { ...msg, result: { ...msg.result, tools: edit(msg.result.tools) } } };
  };
  if (Array.isArray(parsed)) {
    const out = parsed.map(one);
    return out.some((o) => o.changed) ? out.map((o) => o.value) : undefined;
  }
  const out = one(parsed);
  return out.changed ? out.value : undefined;
}

/** Past this much text without an event boundary, the stream is cut (no event is that large). */
const MAX_EVENT_CHARS = 16 * 1024 * 1024;
const BOUNDARY = /\r\n\r\n|\n\n|\r\r/;

/** One event block (without its blank line), with its data edited when it holds a `tools/list` result. */
function editEvent(block: string, edit: (tools: McpToolEntry[]) => McpToolEntry[]): string {
  const lines = block.split(/\r\n|\n|\r/);
  const data: string[] = [];
  const rest: string[] = [];
  for (const line of lines) {
    if (line === 'data' || line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    else rest.push(line);
  }
  if (data.length === 0) return block;
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.join('\n'));
  } catch {
    return block;
  }
  const edited = editToolsListResults(parsed, edit);
  if (edited === undefined) return block;
  return [...rest, `data: ${JSON.stringify(edited)}`].join('\n');
}

/**
 * A copy of an SSE stream with every `tools/list` result edited. Events pass
 * through whole, one at a time; an event is never split across the edit.
 */
export function editSseStream(source: Readable, edit: (tools: McpToolEntry[]) => McpToolEntry[]): Readable {
  source.setEncoding('utf8');
  let buffer = '';
  async function* run(): AsyncGenerator<string> {
    for await (const chunk of source) {
      buffer += chunk as string;
      for (;;) {
        const m = BOUNDARY.exec(buffer);
        if (!m) break;
        const block = buffer.slice(0, m.index);
        buffer = buffer.slice(m.index + m[0].length);
        yield `${editEvent(block, edit)}\n\n`;
      }
      if (buffer.length > MAX_EVENT_CHARS) throw new Error('event too large');
    }
    // An unterminated last event is never dispatched by a client; edited anyway, so nothing unfiltered passes.
    if (buffer.length > 0) yield editEvent(buffer, edit);
  }
  const out = Readable.from(run(), { objectMode: false });
  out.on('close', () => source.destroy());
  return out;
}
