import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A model API on loopback for the session-resume tests
 * (docs/system/self-hosted-cloud.md §25.2): enough of Anthropic Messages
 * (`POST /v1/messages`, streaming SSE, `/v1/messages/count_tokens`) for
 * Claude Code, and of OpenAI Responses (`POST /v1/responses`, SSE) for Codex
 * with `CODEX_API_KEY` and `-c openai_base_url=…`. No network, no account, no
 * real key: a request carrying anything but the fake keys below is refused,
 * so a real token can never be spent or leaked here.
 *
 * Answers are deterministic and come from the request body alone, which is
 * how a test proves a resumed or seeded session really carried the earlier
 * turns: "the secret word is X" said in an earlier user turn is what "what is
 * the secret word" is answered from.
 */

export const FAKE_ANTHROPIC_KEY = 'sk-ant-fake-not-real';
export const FAKE_OPENAI_KEY = 'sk-fake-not-real';

export type FakeApi = 'anthropic' | 'openai';

export interface FakeTurn {
  role: 'user' | 'assistant';
  text: string;
}

export interface RecordedRequest {
  api: FakeApi;
  method: string;
  path: string;
  /** Parsed JSON body, or the raw text when it is not JSON. */
  body: unknown;
  /** The conversation the request carried, tool calls and context blocks left out. */
  turns: FakeTurn[];
  /** The whole body as text, for "does the request contain X" assertions. */
  raw: string;
  /** What was answered. */
  reply: string | null;
}

export interface FakeModelServer {
  /** `http://127.0.0.1:<port>` */
  url: string;
  requests: RecordedRequest[];
  /** Only the requests that ask a model for a reply (not token counts or model lists). */
  modelRequests(): RecordedRequest[];
  /** Forget the recorded requests. */
  reset(): void;
  close(): Promise<void>;
}

/** Context the CLIs add around the person's text, which is not a turn. */
const CONTEXT_BLOCK = /^\s*<(system-reminder|environment_context|user_instructions|permissions[^>]*|turn_aborted|local-command-[a-z-]+|command-[a-z-]+)>/;
const AGENTS_BLOCK = /^\s*# AGENTS\.md instructions/;

const isContext = (text: string) => CONTEXT_BLOCK.test(text) || AGENTS_BLOCK.test(text);

function blockTexts(content: unknown, textTypes: string[]): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  const out: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const b = block as { type?: string; text?: unknown };
    if (typeof b.text === 'string' && (!b.type || textTypes.includes(b.type))) out.push(b.text);
  }
  return out;
}

function turnsFrom(items: unknown, textTypes: string[]): FakeTurn[] {
  const turns: FakeTurn[] = [];
  if (typeof items === 'string') return [{ role: 'user', text: items }];
  if (!Array.isArray(items)) return turns;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const m = item as { role?: string; type?: string; content?: unknown };
    if (m.type && m.type !== 'message') continue;
    if (m.role !== 'user' && m.role !== 'assistant') continue;
    for (const text of blockTexts(m.content, textTypes)) {
      if (m.role === 'user' && isContext(text)) continue;
      if (text.trim()) turns.push({ role: m.role, text });
    }
  }
  return turns;
}

export const turnsFromAnthropic = (body: { messages?: unknown }): FakeTurn[] => turnsFrom(body.messages, ['text']);
export const turnsFromResponses = (body: { input?: unknown }): FakeTurn[] => turnsFrom(body.input, ['input_text', 'output_text']);

/**
 * The reply, from the conversation alone. `FAKE-SAY: <text>` in the last
 * user turn is answered with exactly that text; "what is the secret word" with the
 * word the latest user turn that gave one did ("the secret word is X": an earlier turn,
 * or a history seed in the same message); anything else with
 * an acknowledgement that counts the user turns, so a test can see how much
 * history arrived.
 */
export function fakeReply(turns: FakeTurn[]): string {
  const users = turns.filter((t) => t.role === 'user');
  const last = users[users.length - 1]?.text ?? '';
  const say = /FAKE-SAY:\s*(.+)/.exec(last);
  if (say) return say[1]!.trim();
  if (/what is the secret word/i.test(last)) {
    for (const t of [...users].reverse()) {
      const m = /secret word is (\w+)/i.exec(t.text);
      if (m) return `the secret word is ${m[1]}`;
    }
    return 'I do not know the secret word';
  }
  return `FAKE-ACK (user turns: ${users.length})`;
}

const approxTokens = (s: string) => Math.max(1, Math.ceil(s.length / 4));

function sse(res: ServerResponse, events: Array<[string, unknown]>): void {
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
}

function anthropicMessage(model: string, text: string, inputTokens: number) {
  return {
    id: 'msg_fake_01',
    type: 'message',
    role: 'assistant',
    model,
    content: [{ type: 'text', text }],
    stop_reason: 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: inputTokens, output_tokens: approxTokens(text) },
  };
}

function anthropicStream(res: ServerResponse, model: string, text: string, inputTokens: number): void {
  const message = anthropicMessage(model, text, inputTokens);
  sse(res, [
    ['message_start', { type: 'message_start', message: { ...message, content: [], stop_reason: null, usage: { input_tokens: inputTokens, output_tokens: 1 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['ping', { type: 'ping' }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: approxTokens(text) } }],
    ['message_stop', { type: 'message_stop' }],
  ]);
}

function responsesObject(model: string, text: string, inputTokens: number, status: 'in_progress' | 'completed') {
  const done = status === 'completed';
  const outputTokens = approxTokens(text);
  return {
    id: 'resp_fake_01',
    object: 'response',
    created_at: 0,
    status,
    model,
    output: done ? [{ type: 'message', id: 'msg_fake_01', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }] : [],
    usage: done ? { input_tokens: inputTokens, input_tokens_details: { cached_tokens: 0 }, output_tokens: outputTokens, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: inputTokens + outputTokens } : null,
  };
}

function responsesStream(res: ServerResponse, model: string, text: string, inputTokens: number): void {
  const item = { type: 'message', id: 'msg_fake_01', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] };
  sse(res, [
    ['response.created', { type: 'response.created', response: responsesObject(model, text, inputTokens, 'in_progress') }],
    ['response.output_item.added', { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } }],
    ['response.content_part.added', { type: 'response.content_part.added', item_id: 'msg_fake_01', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } }],
    ['response.output_text.delta', { type: 'response.output_text.delta', item_id: 'msg_fake_01', output_index: 0, content_index: 0, delta: text }],
    ['response.output_text.done', { type: 'response.output_text.done', item_id: 'msg_fake_01', output_index: 0, content_index: 0, text }],
    ['response.content_part.done', { type: 'response.content_part.done', item_id: 'msg_fake_01', output_index: 0, content_index: 0, part: item.content[0] }],
    ['response.output_item.done', { type: 'response.output_item.done', output_index: 0, item }],
    ['response.completed', { type: 'response.completed', response: responsesObject(model, text, inputTokens, 'completed') }],
  ]);
}

function keyOf(req: IncomingMessage): string {
  const bearer = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization ?? ''));
  return bearer?.[1] ?? String(req.headers['x-api-key'] ?? '');
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

export async function startFakeModelServer(): Promise<FakeModelServer> {
  const requests: RecordedRequest[] = [];
  const server: Server = createServer((req, res) => {
    void (async () => {
      const raw = await readBody(req);
      const path = (req.url ?? '/').split('?')[0]!;
      const record = (api: FakeApi, body: unknown, turns: FakeTurn[], reply: string | null) =>
        requests.push({ api, method: req.method ?? 'GET', path, body, turns, raw, reply });
      let body: unknown = raw;
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        /* keep the raw text */
      }
      const model = String((body as { model?: unknown }).model ?? 'fake-model');
      const key = keyOf(req);
      const fakeKey = key.startsWith('sk-ant-fake') || key.startsWith('sk-fake');
      if (key && !fakeKey) {
        // Never let a real credential reach (or be recorded by) a test double.
        return json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'only the fake keys are accepted here' } });
      }
      if (path === '/v1/messages' && req.method === 'POST') {
        const turns = turnsFromAnthropic(body as { messages?: unknown });
        const reply = fakeReply(turns);
        record('anthropic', body, turns, reply);
        const inputTokens = approxTokens(raw);
        return (body as { stream?: boolean }).stream ? anthropicStream(res, model, reply, inputTokens) : json(res, 200, anthropicMessage(model, reply, inputTokens));
      }
      if (path === '/v1/messages/count_tokens' && req.method === 'POST') {
        record('anthropic', body, [], null);
        return json(res, 200, { input_tokens: approxTokens(raw) });
      }
      if (path === '/v1/responses' && req.method === 'POST') {
        const turns = turnsFromResponses(body as { input?: unknown });
        const reply = fakeReply(turns);
        record('openai', body, turns, reply);
        const inputTokens = approxTokens(raw);
        return (body as { stream?: boolean }).stream === false ? json(res, 200, responsesObject(model, reply, inputTokens, 'completed')) : responsesStream(res, model, reply, inputTokens);
      }
      if (req.method === 'GET' && path === '/v1/responses') {
        // Codex tries a WebSocket first. Saying plainly that this is not one lets it fall back at once.
        record('openai', body, [], null);
        return json(res, 426, { type: 'error', error: { type: 'upgrade_required', message: 'no WebSocket here' } });
      }
      if (req.method === 'GET' && /\/models$/.test(path)) {
        record(path.startsWith('/v1/') ? 'anthropic' : 'openai', body, [], null);
        return json(res, 200, { data: [], has_more: false, models: [] });
      }
      record('anthropic', body, [], null);
      json(res, 404, { type: 'error', error: { type: 'not_found_error', message: `fake model server: ${req.method} ${path}` } });
    })().catch(() => res.destroy());
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    modelRequests: () => requests.filter((r) => r.reply !== null),
    reset: () => void (requests.length = 0),
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}
