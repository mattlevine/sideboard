/**
 * The proxy every registered remote MCP server reaches agents through
 * (docs/system/architecture.md, Registered MCP servers). An agent's config
 * holds only `<proxy>/mcp/<server id>` and a random bearer minted for that
 * launch and bound to its project. On every request the proxy checks the
 * bearer, that the launch is still running, and that the server is still
 * enabled and in that project's scope, then adds the real credentials (OAuth
 * access token, refreshed as needed, and static headers) and forwards. Tokens
 * and header values never leave this process.
 *
 * One implementation, two hosts ({@link McpProxy}):
 * - **The Mac** (#579): listens on 127.0.0.1 in the process that spawns agents
 *   (desktop main or `sideboard serve`), on its own port: never on the HTTP
 *   connector's origin, which an edge tunnel can expose. Module functions
 *   below; no policy, so requests pass through unparsed, as #579 shipped.
 * - **The cloud host** (docs/system/self-hosted-cloud.md §2.6, S3): reached
 *   on 8791 through each workspace's transparent proxy, over the cloud vault
 *   (a {@link VaultBackend}), with a {@link McpProxyPolicy}: admission, per-server
 *   tool lists, the `mcp-write` Ask, and the audit log
 *   (cloud/host/mcp-broker.ts).
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { bearerToken } from '../edge/protocol.js';
import { fetchWithSignIn, McpAccessWithdrawnError, mcpDestination } from '../integrations/mcp-server-fetch.js';
import { startMcpOAuthRefresher } from '../integrations/mcp-server-oauth.js';
import { macVaultBackend, type VaultBackend } from '../integrations/mcp-vault-backend.js';
import type { McpServerRecord } from '../store/mcp-servers.js';
import { editSseStream, editToolsListResults, type McpToolEntry } from './mcp-jsonrpc.js';
import { MCP_HTTP_METHODS, strictlyRefusedMethod } from './mcp-strict.js';

const MAX_BODY_BYTES = 8 * 1024 * 1024;
/** A JSON response the policy edits is read whole; past this it is refused. */
const MAX_JSON_RESPONSE_BYTES = 16 * 1024 * 1024;

/** Request headers never forwarded: hop-by-hop, the agent's bearer, and what fetch sets itself. */
const DROP_REQUEST = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'authorization',
  'content-length',
  'accept-encoding',
  'cookie',
  'origin',
]);

/**
 * Response headers never returned: hop-by-hop, encodings fetch already
 * undid, cookies, and `WWW-Authenticate` (it would send the agent to sign in
 * to the real server itself).
 */
const DROP_RESPONSE = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-encoding',
  'content-length',
  'www-authenticate',
  'set-cookie',
]);

/** One agent launch's grant: what its bearer may reach. */
export type McpLaunch = {
  /** The launch's project: a registered repo path on the Mac, the project on the cloud host; null for none. */
  project: string | null;
  serverIds: ReadonlySet<string>;
  /** Cloud host: the workspace and launch the bearer was minted for (audit, and the `mcp-write` binding). */
  workspace?: string;
  launch?: string;
};

export type JsonRpcId = string | number | null;

/** A `tools/call` the policy decides before it is forwarded. */
export type McpToolCall = {
  launch: McpLaunch;
  server: McpServerRecord;
  tool: string;
  args: Record<string, unknown>;
  id: JsonRpcId;
};

export type McpToolDecision = { ok: true } | { ok: false; message: string; code?: number };

/** A request that reached the server, or an invalid `tools/call` answered here: metadata only. */
export type McpRequestInfo = { serverId: string; launch: McpLaunch; httpMethod: string; rpcMethods: string[]; outcome: 'forwarded' | 'refused-invalid' };

/** A request refused before it reached the server. */
export type McpRefusal = { status: number; reason: string; serverId: string | null; launch: McpLaunch | null; connection?: string | null };

/**
 * What a host adds to the shared proxy. With a policy, every POST body must
 * be JSON-RPC (the proxy parses it), at most one `tools/call` rides a
 * request, and every response (JSON and SSE) passes through {@link tools}.
 */
export interface McpProxyPolicy {
  /** Every request, first: a cloud host that is not serving answers 503 (§19.1 R4). */
  admit?(): { status: number; headers: Record<string, string>; body: string } | null;
  /** Every request refused before it reached the server. */
  refused?(refusal: McpRefusal): void;
  /** Every other request that is not a `tools/call` the policy decided (forwarded, or an invalid call). */
  request?(info: McpRequestInfo): void;
  /** Decide a `tools/call` before it is forwarded. May hold it (the `mcp-write` Ask). */
  toolCall(call: McpToolCall, signal: AbortSignal): Promise<McpToolDecision>;
  /** Held to MCP's reads and judged calls, and sent only what was parsed (a taken-over workspace). */
  strict?(launch: McpLaunch): boolean;
  /** The tools this launch may see from this server's `tools/list` result. */
  tools(server: McpServerRecord, launch: McpLaunch, tools: McpToolEntry[]): McpToolEntry[];
}

/** One request in flight. `signedIn`: it started on an OAuth sign-in, so losing that sign-in ends it. */
/** `destination`: the URL and credential version it started on ({@link mcpDestination}); a change ends it, held or streaming. */
type Active = { launchKey: string; serverId: string; signedIn: boolean; destination: string; abort: AbortController };

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

function reply(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: message }));
}

/** An MCP error for one JSON-RPC request: HTTP 200 with a JSON-RPC error body, as a server would answer. */
function replyRpcError(res: ServerResponse, id: JsonRpcId, code: number, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }));
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Request headers the agent sent that may go upstream. */
function forwardHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (DROP_REQUEST.has(key) || value == null) continue;
    headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  }
  return headers;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The one `tools/call` in a parsed body, `null` for none, or why the body is refused. */
function toolCallOf(parsed: unknown): { call: Record<string, unknown> | null } | { refuse: string } {
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  if (messages.length === 0 || !messages.every(isObject)) return { refuse: 'The request is not JSON-RPC.' };
  const calls = messages.filter((m) => m.method === 'tools/call');
  if (calls.length === 0) return { call: null };
  // Each call is decided (and possibly held for a person) on its own.
  if (Array.isArray(parsed)) return { refuse: 'Send one tools/call per request.' };
  return { call: calls[0]! };
}

/** The JSON-RPC method names in a parsed body (at most 20, each cut to 64 characters). */
function rpcMethodsOf(parsed: unknown): string[] {
  const messages = Array.isArray(parsed) ? parsed : [parsed];
  return messages
    .slice(0, 20)
    .map((m) => (isObject(m) ? (typeof m.method === 'string' ? m.method.slice(0, 64) : 'response') : 'invalid'));
}

export class McpProxy {
  private readonly launches = new Map<string, McpLaunch>();
  private readonly active = new Set<Active>();
  private unsubscribe: (() => void) | null = null;

  constructor(
    readonly backend: VaultBackend = macVaultBackend,
    readonly policy: McpProxyPolicy | null = null,
    /** Put before each bearer (the cloud host's `sbmcp_`, so a dump search finds them); none on the Mac. */
    private readonly bearerPrefix = '',
  ) {}

  /** Watch the store (withdrawals close live requests) and keep this host's sign-ins fresh. */
  attach(): () => void {
    if (!this.unsubscribe) {
      const off = this.backend.onChanged((list) => this.sweepActive(list));
      const stopRefresher = startMcpOAuthRefresher(this.backend);
      this.unsubscribe = () => {
        off();
        stopRefresher();
      };
    }
    return () => this.detach();
  }

  detach(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /**
   * Mint a bearer for one agent launch, bound to its project and these
   * servers. `end` refuses the bearer from then on and closes its open streams.
   */
  beginLaunch(launch: McpLaunch): { bearer: string; end: () => void } {
    const bearer = `${this.bearerPrefix}${randomBytes(32).toString('base64url')}`;
    const key = hashToken(bearer);
    this.launches.set(key, { ...launch, serverIds: new Set(launch.serverIds) });
    return {
      bearer,
      end: () => {
        this.launches.delete(key);
        for (const a of this.active) if (a.launchKey === key) a.abort.abort();
      },
    };
  }

  /** The launch a bearer belongs to, if it is still running. */
  launchFor(bearer: string | null | undefined): McpLaunch | null {
    return bearer ? (this.launches.get(hashToken(bearer)) ?? null) : null;
  }

  /** Forget every launch and close every request (tests, Lock). */
  endAll(): void {
    this.launches.clear();
    for (const a of this.active) a.abort.abort();
    this.active.clear();
  }

  /** Requests in flight (tests). */
  get inFlight(): number {
    return this.active.size;
  }

  /** Is this launch still allowed to reach this server right now? */
  private allowed(launch: McpLaunch | undefined, serverId: string, record: McpServerRecord | undefined): string | null {
    if (!launch) return 'This launch has ended.';
    if (!launch.serverIds.has(serverId)) return 'This server is not part of this launch.';
    if (!record || record.transport !== 'http' || !record.url) return 'This MCP server was removed.';
    if (!record.enabled) return 'This MCP server is turned off in Sideboard.';
    if (!this.backend.allowedFor(record, launch.project)) return "This MCP server is not available to this chat's project.";
    return null;
  }

  /** Why this request may no longer reach its server: the grant check plus the sign-in it started on. */
  private withdrawn(a: Active, record: McpServerRecord | undefined): string | null {
    const refused = this.allowed(this.launches.get(a.launchKey), a.serverId, record);
    if (refused) return refused;
    if (record?.oauth?.state === 'needs-auth') return 'This MCP server needs sign-in.';
    if (a.signedIn && !record?.oauth) return 'This MCP server was disconnected.';
    // Held for an answer or streaming: a new URL or new credentials never inherit this request.
    if (record && mcpDestination(record) !== a.destination) return "This MCP server's address or credentials changed.";
    return null;
  }

  /** Close requests and streams a disable, removal, re-scope, Disconnect, needs sign-in, or ended launch no longer allows. */
  sweepActive(list: McpServerRecord[] = this.backend.list()): void {
    if (this.active.size === 0) return;
    const servers = new Map(list.map((s) => [s.id, s]));
    for (const a of this.active) {
      const why = this.withdrawn(a, servers.get(a.serverId));
      if (why) a.abort.abort(why);
    }
  }

  private refuse(res: ServerResponse, refusal: McpRefusal, message: string): void {
    this.policy?.refused?.(refusal);
    reply(res, refusal.status, message);
  }

  /**
   * One request. `bind`, when given, is asked about the launch the bearer
   * names (the cloud host's router: is it this connection's workspace?). A
   * reason refuses it with 401 and the same answer as an unknown bearer, so
   * nothing about another workspace's launches leaks; the reason is audited.
   */
  async handle(req: IncomingMessage, res: ServerResponse, bind?: (launch: McpLaunch) => string | null, meta: { connection?: string } = {}): Promise<void> {
    // Every refusal names the connection it came in on (the cloud router's workspace), even for an unknown bearer.
    const refuseHere = (refusal: McpRefusal, message: string) : void => this.refuse(res, { ...refusal, connection: meta.connection ?? null }, message);
    const denied = this.policy?.admit?.();
    if (denied) {
      res.writeHead(denied.status, denied.headers);
      res.end(denied.body);
      return;
    }
    // Agents send no Origin; a browser page probing loopback does.
    if (req.headers.origin) return refuseHere({ status: 403, reason: 'browser', serverId: null, launch: null }, 'Browsers may not use this endpoint.');
    const match = /^\/mcp\/([A-Za-z0-9_-]{1,64})\/?$/.exec((req.url ?? '').split('?')[0] ?? '');
    if (!match) return refuseHere({ status: 404, reason: 'no-route', serverId: null, launch: null }, 'Not found.');
    const serverId = match[1]!;
    const bearer = bearerToken(req.headers.authorization);
    const launchKey = bearer ? hashToken(bearer) : '';
    const launch = this.launches.get(launchKey);
    if (!bearer || !launch) return refuseHere({ status: 401, reason: 'unknown-launch', serverId, launch: null }, 'Unknown or ended launch.');
    const unbound = bind?.(launch);
    if (unbound) return refuseHere({ status: 401, reason: unbound, serverId, launch }, 'Unknown or ended launch.');

    const record = this.backend.list().find((s) => s.id === serverId);
    const refused = this.allowed(launch, serverId, record);
    if (refused || !record) return refuseHere({ status: 403, reason: refused ?? 'removed', serverId, launch }, refused ?? 'This MCP server was removed.');
    if (record.oauth?.state === 'needs-auth') {
      return refuseHere({ status: 401, reason: 'needs-sign-in', serverId, launch }, `${record.name} needs sign-in: Sideboard → Settings → Connectors → MCP servers → Connect.`);
    }

    // Registered before the body is read: a withdrawal while it arrives cancels it.
    const abort = new AbortController();
    const entry: Active = { launchKey, serverId, signedIn: record.oauth?.state === 'connected', destination: mcpDestination(record), abort };
    this.active.add(entry);
    res.on('close', () => {
      this.active.delete(entry);
      if (!res.writableFinished) abort.abort();
    });
    if (this.policy && !MCP_HTTP_METHODS.has(req.method ?? 'GET')) return refuseHere({ status: 405, reason: 'method', serverId, launch }, 'Method not allowed.');
    let body = await readBody(req);
    if (!body) return refuseHere({ status: 413, reason: 'too-large', serverId, launch }, 'Request too large.');
    if (abort.signal.aborted) return refuseHere({ status: 403, reason: 'withdrawn', serverId, launch }, 'Access to this MCP server was withdrawn.');

    const httpMethod = (req.method ?? 'GET').slice(0, 16);
    let rpcMethods: string[] = [];
    let decided = false;
    if (this.policy && req.method === 'POST') {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body.toString('utf8'));
      } catch {
        return refuseHere({ status: 400, reason: 'not-json-rpc', serverId, launch }, 'The request is not JSON-RPC.');
      }
      rpcMethods = rpcMethodsOf(parsed);
      if (this.policy.strict?.(launch)) {
        const method = strictlyRefusedMethod(parsed);
        if (method !== null) return refuseHere({ status: 403, reason: 'taken-over', serverId, launch }, `${method} waits for your Mac.`);
        // Written out again: a server that reads a repeated key differently gets what was judged.
        body = Buffer.from(JSON.stringify(parsed));
      }
      const found = toolCallOf(parsed);
      if ('refuse' in found) return refuseHere({ status: 400, reason: found.refuse, serverId, launch }, found.refuse);
      if (found.call) {
        const params = isObject(found.call.params) ? found.call.params : {};
        const id = (typeof found.call.id === 'string' || typeof found.call.id === 'number' ? found.call.id : null) as JsonRpcId;
        const args = params.arguments === undefined ? {} : params.arguments;
        if (typeof params.name !== 'string' || !isObject(args)) {
          this.policy.request?.({ serverId, launch, httpMethod, rpcMethods, outcome: 'refused-invalid' });
          return replyRpcError(res, id, -32602, 'Invalid tools/call parameters.');
        }
        decided = true;
        const decision = await this.policy.toolCall({ launch, server: record, tool: params.name, args, id }, abort.signal);
        if (abort.signal.aborted) {
          const why = typeof abort.signal.reason === 'string' ? abort.signal.reason : 'Access to this MCP server was withdrawn.';
          return refuseHere({ status: 403, reason: why, serverId, launch }, why);
        }
        if (!decision.ok) return replyRpcError(res, id, decision.code ?? -32001, decision.message);
      }
    }
    // Audited before it is sent, so a request is on record even if the server never answers.
    if (this.policy && !decided) this.policy.request?.({ serverId, launch, httpMethod, rpcMethods, outcome: 'forwarded' });

    try {
      const upstream = await fetchWithSignIn(
        serverId,
        record.url!,
        {
          method: req.method ?? 'GET',
          headers: forwardHeaders(req),
          // Under a policy only a POST body was judged, so only that one goes on.
          ...(body.length > 0 && req.method !== 'GET' && req.method !== 'HEAD' && (!this.policy || req.method === 'POST') ? { body } : {}),
          redirect: 'manual',
          signal: abort.signal,
        },
        // Right before each send, on the live list: bearer, enabled, scope, sign-in.
        (current) => {
          const why = abort.signal.aborted ? 'Access to this MCP server was withdrawn.' : this.withdrawn(entry, current);
          if (why) throw new McpAccessWithdrawnError(why);
        },
        this.backend,
      );
      if (upstream.status === 401) {
        await upstream.body?.cancel().catch(() => undefined);
        return refuseHere({ status: 401, reason: 'needs-sign-in', serverId, launch }, `${record.name} needs sign-in: Sideboard → Settings → Connectors → MCP servers → Connect.`);
      }
      const headers: Record<string, string> = {};
      upstream.headers.forEach((value, key) => {
        if (!DROP_RESPONSE.has(key)) headers[key] = value;
      });
      if (!upstream.body) {
        res.writeHead(upstream.status, headers);
        res.end();
        return;
      }
      const stream = Readable.fromWeb(upstream.body as unknown as NodeWebReadableStream);
      const type = (upstream.headers.get('content-type') ?? '').toLowerCase();
      if (this.policy && type.includes('application/json')) {
        // Read whole, so a denied tool never reaches the agent in a partial body.
        const text = await readLimited(stream, MAX_JSON_RESPONSE_BYTES);
        if (text === null) return reply(res, 502, 'The MCP server answered with too much data.');
        let out = text;
        try {
          const edited = editToolsListResults(JSON.parse(text), (tools) => this.policy!.tools(record, launch, tools));
          if (edited !== undefined) out = JSON.stringify(edited);
        } catch {
          // Not JSON: nothing in it can be a tools/list result.
        }
        res.writeHead(upstream.status, headers);
        res.end(out);
        return;
      }
      res.writeHead(upstream.status, headers);
      res.flushHeaders();
      // Every event stream is edited (a resumed GET can replay a tools/list answer).
      const out = this.policy && type.includes('text/event-stream') ? editSseStream(stream, (tools) => this.policy!.tools(record, launch, tools)) : stream;
      out.on('error', () => res.destroy());
      out.pipe(res);
    } catch (err) {
      if (err instanceof McpAccessWithdrawnError) return refuseHere({ status: 403, reason: err.message, serverId, launch }, err.message);
      reply(res, abort.signal.aborted ? 499 : 502, 'The MCP server could not be reached.');
    }
  }
}

async function readLimited(stream: Readable, max: number): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Buffer);
    size += buf.length;
    if (size > max) {
      stream.destroy();
      return null;
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// ── The Mac's proxy (#579) ─────────────────────────────────────────────────

const macProxy = new McpProxy(macVaultBackend);
let listening: Promise<{ origin: string; server: Server }> | null = null;

/** Start the proxy once per process; resolves to its origin (`http://127.0.0.1:<port>`). */
export function ensureRegisteredMcpProxy(): Promise<string> {
  if (!listening) {
    listening = new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        void macProxy.handle(req, res).catch(() => reply(res, 500, 'Proxy error.'));
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.unref();
        macProxy.attach();
        resolve({ origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server });
      });
    });
    listening.catch(() => {
      listening = null;
    });
  }
  return listening.then((l) => l.origin);
}

/**
 * Mint a bearer for one agent launch: bound to that chat's project (`null`:
 * an unregistered path, All-projects servers only) and these servers. `end`
 * refuses the bearer from then on and closes its open streams.
 */
export function beginRegisteredMcpLaunch(
  repoRoot: string | null,
  serverIds: Iterable<string>,
): { bearer: string; end: () => void } {
  return macProxy.beginLaunch({ project: repoRoot, serverIds: new Set(serverIds) });
}

/** Tests: stop listening and forget every launch. */
export async function closeRegisteredMcpProxy(): Promise<void> {
  const l = await listening?.catch(() => null);
  listening = null;
  macProxy.endAll();
  if (!l) return;
  macProxy.detach();
  l.server.closeAllConnections?.();
  await new Promise<void>((resolve) => l.server.close(() => resolve()));
}
