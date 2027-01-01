/**
 * A sealed run's way to its own model (docs/system/cloud-automations-prompts.md).
 * A model's API can itself fetch from the web, so the egress proxy ends TLS for
 * it and takes only what a turn sends: the client's own tools, content that is
 * in the request, and the sign-in this launch was given (so nothing goes to
 * another account). Anything not expressly allowed is refused.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse, OutgoingHttpHeaders } from 'node:http';
import https from 'node:https';
import { dirname } from 'node:path';
import { readBody } from '../github/http.js';
import { CODEX_AUTH_ENV } from '../sign-in.js';
import type { ProxyTls } from './github-ca.js';
import { terminate, type Intercept } from './github-intercept.js';

/** Where a model's name is connected to: the address the proxy checked. */
export type Dial = (host: string) => Promise<{ address: string; port: number; ca?: string }>;

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** Hashes of every sign-in a launch's env carries. */
export function signInHashes(env: Readonly<Record<string, string>>): string[] {
  const values = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_API_KEY'].map((name) => env[name]);
  const auth = env[CODEX_AUTH_ENV];
  if (auth) {
    try {
      const parsed = JSON.parse(auth) as { OPENAI_API_KEY?: unknown; tokens?: { access_token?: unknown } };
      for (const v of [parsed.OPENAI_API_KEY, parsed.tokens?.access_token]) if (typeof v === 'string') values.push(v);
    } catch {
      // Not an auth.json: nothing in it is a sign-in.
    }
  }
  return values.flatMap((v) => (v ? [sha256(v)] : []));
}

/** The newest kept, so two chats' launches and a renewed token all pass. */
const KEPT = 40;

export function readSignIns(path: string): ReadonlySet<string> {
  try {
    return new Set(readFileSync(path, 'utf8').split('\n').filter(Boolean));
  } catch {
    return new Set();
  }
}

export function noteSignIns(path: string, hashes: readonly string[]): void {
  const all = [...new Set([...hashes, ...readSignIns(path)])].slice(0, KEPT);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${all.join('\n')}\n`, { mode: 0o644 });
  renameSync(`${path}.tmp`, path);
}

const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const extra = (value: Record<string, unknown>, allowed: readonly string[]): string | null => Object.keys(value).find((k) => !allowed.includes(k))?.slice(0, 40) ?? null;

// ── Anthropic's Messages API ────────────────────────────────────────────────

const MESSAGE_KEYS = ['model', 'messages', 'system', 'tools', 'tool_choice', 'metadata', 'max_tokens', 'thinking', 'context_management', 'output_config', 'stream', 'temperature', 'top_p', 'top_k', 'stop_sequences', 'service_tier', 'speed', 'diagnostics'];

/**
 * The blocks a turn sends. A block can also declare a tool, one the API runs
 * included, so a type not listed here is refused.
 */
const BLOCKS = new Set(['text', 'image', 'document', 'search_result', 'tool_use', 'tool_result', 'tool_reference', 'thinking', 'redacted_thinking', 'compaction']);

/** Content that is all in the request: a `url` or a `file` source is fetched by the API. */
function contentProblem(content: unknown): string | null {
  if (!Array.isArray(content)) return content === undefined || typeof content === 'string' ? null : 'content is not text or blocks';
  for (const block of content) {
    if (!isObject(block)) return 'a content block is not an object';
    // Adding or dropping a tool already declared in `tools`, which was checked there.
    if (block.type === 'tool_addition' || block.type === 'tool_removal') {
      if (!isObject(block.tool) || block.tool.type !== 'tool_reference') return 'a sealed run declares its tools up front';
      continue;
    }
    if (typeof block.type !== 'string' || !BLOCKS.has(block.type)) return 'a sealed run’s request holds a kind of content that is not listed';
    const source = block.source;
    if (isObject(source)) {
      if (source.type !== 'base64' && source.type !== 'text' && source.type !== 'content') return 'a sealed run sends what it shows the model, not where to fetch it';
      const inner = source.type === 'content' ? contentProblem(source.content) : null;
      if (inner) return inner;
    }
    const inner = block.type === 'tool_result' ? contentProblem(block.content) : null;
    if (inner) return inner;
  }
  return null;
}

/** Claude Code's prompt-cache check: the id of the reply before this one. There is nothing in it to fetch. */
function diagnosticsProblem(value: unknown): string | null {
  if (value === undefined) return null;
  const id = isObject(value) && !extra(value, ['previous_message_id']) ? value.previous_message_id : false;
  return id === undefined || id === null || (typeof id === 'string' && id.length <= 200) ? null : 'a sealed run’s request may set only which reply came before in diagnostics';
}

function messagesProblem(body: Record<string, unknown>): string | null {
  const key = extra(body, MESSAGE_KEYS);
  if (key) return `a sealed run’s request may not set ${key}`;
  const { tools, messages, system } = body;
  // A tool with a `type` other than `custom` is one the API runs itself: web search, web fetch, code.
  if (tools !== undefined && !(Array.isArray(tools) && tools.every((t) => isObject(t) && (t.type === undefined || t.type === 'custom')))) return 'a sealed run has no web tools';
  const diagnostics = diagnosticsProblem(body.diagnostics);
  if (diagnostics) return diagnostics;
  if (!Array.isArray(messages)) return 'there are no messages';
  for (const m of messages) {
    if (!isObject(m)) return 'a message is not an object';
    // `output_config` on a message changes the effort from there on.
    const other = extra(m, ['role', 'content', 'output_config']) ?? (m.output_config === undefined ? null : isObject(m.output_config) ? extra(m.output_config, ['effort']) : 'output_config');
    if (other) return `a sealed run’s message may not set ${other}`;
    const problem = contentProblem(m.content);
    if (problem) return problem;
  }
  return contentProblem(system);
}

// ── OpenAI's Responses API, as Codex uses it ────────────────────────────────

const RESPONSE_KEYS = ['model', 'instructions', 'input', 'tools', 'tool_choice', 'parallel_tool_calls', 'reasoning', 'store', 'stream', 'include', 'prompt_cache_key', 'prompt_cache_retention', 'text', 'client_metadata', 'metadata', 'service_tier', 'max_output_tokens', 'truncation', 'temperature', 'top_p'];

/** Tools the client runs itself. */
function toolsProblem(tools: unknown): string | null {
  if (!Array.isArray(tools)) return 'tools is not a list';
  for (const t of tools) {
    if (!isObject(t)) return 'a tool is not an object';
    if (t.type === 'namespace') {
      const inner = toolsProblem(t.tools);
      if (inner) return inner;
    } else if (t.type !== 'function' && t.type !== 'custom' && t.type !== 'local_shell' && !(t.type === 'tool_search' && t.execution === 'client')) {
      return 'a sealed run has no web tools';
    }
  }
  return null;
}

/** What Codex puts in `input`. An item with no type is a message. */
const ITEMS = new Set(['message', 'reasoning', 'function_call', 'function_call_output', 'custom_tool_call', 'custom_tool_call_output', 'local_shell_call', 'local_shell_call_output', 'tool_search_call', 'tool_search_output', 'additional_tools', 'configuration_update', 'agent_message', 'compaction', 'compaction_summary', 'compaction_trigger', 'context_compaction']);

function itemsProblem(input: unknown): string | null {
  if (input === undefined || typeof input === 'string') return null;
  const listed = Array.isArray(input) && input.every((i) => isObject(i) && (i.type === undefined ? typeof i.role === 'string' : typeof i.type === 'string' && ITEMS.has(i.type)));
  return listed ? null : 'a sealed run’s request holds a kind of input that is not listed';
}

/** Every object in the input: further tools it declares, and nothing the API would fetch. */
function inputProblem(value: unknown, depth = 0): string | null {
  if (depth > 40) return 'the input is nested too deeply';
  if (!value || typeof value !== 'object') return null;
  for (const [key, inner] of Object.entries(value)) {
    if (key === 'file_url' || key === 'file_id') return 'a sealed run sends what it shows the model, not where to fetch it';
    if (key === 'image_url' && !(typeof inner === 'string' && inner.startsWith('data:'))) return 'a sealed run sends what it shows the model, not where to fetch it';
    const problem = (key === 'tools' ? toolsProblem(inner) : null) ?? inputProblem(inner, depth + 1);
    if (problem) return problem;
  }
  return null;
}

function responsesProblem(body: Record<string, unknown>): string | null {
  const key = extra(body, RESPONSE_KEYS);
  if (key) return `a sealed run’s request may not set ${key}`;
  if (body.store === true) return 'a sealed run’s request is not kept by the API';
  return (body.tools === undefined ? null : toolsProblem(body.tools)) ?? itemsProblem(body.input) ?? inputProblem(body.input);
}

// ── What is taken ───────────────────────────────────────────────────────────

type Route = {
  method: 'GET' | 'HEAD' | 'POST';
  path: string;
  query: RegExp;
  /** Sent with no sign-in: a reachability check. */
  open?: true;
  body?: (body: Record<string, unknown>) => string | null;
};

const NONE = /^$/;
const BETA = /^(beta=true)?$/;
const VERSION = /^(client_version=[A-Za-z0-9._-]{1,40})?$/;
const post = (path: string, body: Route['body'], query = NONE): Route => ({ method: 'POST', path, query, body });

const ROUTES_BY_HOST: Record<string, readonly Route[]> = {
  'api.anthropic.com': [
    { method: 'HEAD', path: '/api/hello', query: NONE, open: true },
    { method: 'GET', path: '/api/hello', query: NONE, open: true },
    post('/v1/messages', messagesProblem, BETA),
    post('/v1/messages/count_tokens', messagesProblem, BETA),
  ],
  'api.openai.com': [post('/v1/responses', responsesProblem), post('/v1/responses/compact', responsesProblem), { method: 'GET', path: '/v1/models', query: VERSION }],
  'chatgpt.com': [
    post('/backend-api/codex/responses', responsesProblem),
    post('/backend-api/codex/responses/compact', responsesProblem),
    { method: 'GET', path: '/backend-api/codex/models', query: VERSION },
    // Codex asks which workspace the sign-in is for before its first turn, and ends the turn without the answer.
    { method: 'GET', path: '/backend-api/wham/accounts/check', query: NONE },
  ],
};

export type ModelRequest = { method: string; host: string; url: string; headers: IncomingHttpHeaders; body: Buffer };

/** Why this request may not go on, or the bytes to send: what was judged, written again. */
export function judgeModelRequest(req: ModelRequest, signIns: ReadonlySet<string>): { reason: string } | { body: Buffer } {
  const [path, ...rest] = req.url.split('?');
  const route = ROUTES_BY_HOST[req.host]?.find((r) => r.method === req.method && r.path === path);
  if (!route || !route.query.test(rest.join('?')) || req.headers.upgrade !== undefined) return { reason: 'a sealed run reaches its model’s API only to run a turn' };
  if (!route.open) {
    const sent = [req.headers.authorization?.replace(/^Bearer\s+/i, ''), req.headers['x-api-key']].filter((v) => v !== undefined);
    if (sent.length === 0 || !sent.every((v) => typeof v === 'string' && signIns.has(sha256(v)))) return { reason: 'a sealed run’s model calls carry the sign-in it was given, and no other' };
  }
  if (req.headers['content-encoding']) return { reason: 'a compressed request cannot be checked' };
  if (!route.body) return req.body.length ? { reason: 'a read carries no body' } : { body: req.body };
  let parsed: unknown;
  try {
    parsed = JSON.parse(req.body.toString('utf8'));
  } catch {
    return { reason: 'the request could not be read, so it was not sent' };
  }
  if (!isObject(parsed)) return { reason: 'the body is not a JSON object' };
  const problem = route.body(parsed);
  return problem ? { reason: problem } : { body: Buffer.from(JSON.stringify(parsed)) };
}

/** A long conversation with images in it. */
const MAX_REQUEST = 64 * 1024 * 1024;
const IDLE_MS = 10 * 60_000;
const DROPPED = /^(connection|keep-alive|proxy-.*|transfer-encoding|upgrade|te|trailer|expect|host|content-length|x-sideboard-machine)$/i;
const carried = (headers: IncomingHttpHeaders): OutgoingHttpHeaders => Object.fromEntries(Object.entries(headers).filter(([k]) => !DROPPED.test(k)));

export function modelGate(opts: { tls: ProxyTls; hosts: readonly string[]; signIns: () => ReadonlySet<string>; dial: Dial; onError?: (reason: string) => void }): Intercept {
  const names = { matches: (host: string) => opts.hosts.includes(host), fallback: opts.hosts[0]!, refused: 'not this run’s model' };
  return terminate(opts, names, async (req: IncomingMessage, res: ServerResponse, host, fail) => {
    try {
      const body = await readBody(req, MAX_REQUEST);
      const judged = judgeModelRequest({ method: req.method ?? 'GET', host, url: req.url ?? '/', headers: req.headers, body }, opts.signIns());
      if ('reason' in judged) return fail(res, 403, judged.reason);
      const to = await opts.dial(host);
      const headers = { ...carried(req.headers), host, ...(req.method === 'POST' ? { 'content-length': judged.body.length } : {}) };
      const upstream = https.request({ host: to.address, port: to.port, servername: host, method: req.method, path: req.url, headers, ...(to.ca ? { ca: to.ca } : {}) });
      upstream.setTimeout(IDLE_MS, () => upstream.destroy(new Error('the model did not answer in time')));
      upstream.on('response', (up) => {
        res.writeHead(up.statusCode ?? 502, carried(up.headers));
        up.pipe(res);
        up.on('error', () => res.destroy());
      });
      upstream.on('error', (err) => fail(res, 502, `the model could not be reached: ${err.message}`));
      res.on('close', () => {
        if (!res.writableFinished) upstream.destroy();
      });
      upstream.end(judged.body);
    } catch (err) {
      req.resume();
      fail(res, 502, `the request could not be checked: ${(err as Error).message}`);
    }
  });
}
