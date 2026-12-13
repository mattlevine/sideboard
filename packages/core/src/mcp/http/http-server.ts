import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Duplex } from 'node:stream';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { SIDEBOARD_TOOL_ANNOTATIONS } from '../tool-annotations.js';
import {
  CONNECTOR_SCOPES,
  ConnectorAuth,
  OAuthError,
  type ConnectorAuthOptions,
  type PendingAuthorization,
  type VerifiedToken,
} from './connector-auth.js';
import { OAUTH_RATE_LIMITED_PATHS, OAuthRateLimit, TokenBuckets } from './rate-limit.js';

/**
 * Sideboard's MCP over Streamable HTTP for an outside assistant, with the
 * OAuth authorization server in the same process.
 *
 * One origin serves both roles so a tunnel in front of it can be a dumb TLS
 * pipe: protected resource metadata (RFC 9728), AS metadata (RFC 8414), DCR
 * and CIMD, a consent page that waits for the person to approve on the Mac,
 * `/token`, `/revoke`, and `/mcp`. `/mcp` only ever serves the external
 * profile (`createSideboardMcpServer({ profile: 'external' })` in
 * `run-http.ts`); the caller passes the factory so tests can count sessions.
 */

const MAX_BODY_BYTES = 1024 * 1024;

export type McpHttpOptions = {
  /** Bind address. Loopback unless a tunnel terminates TLS on this Mac. */
  host?: string;
  port?: number;
  /** A fresh MCP server per session, already narrowed to the external profile. */
  createMcpServer: () => Promise<McpServer>;
  redirectAllow?: ConnectorAuthOptions['redirectAllow'];
  cimdHosts?: ConnectorAuthOptions['cimdHosts'];
  fetchImpl?: ConnectorAuthOptions['fetchImpl'];
  /** Persist clients, grants, and token hashes (the host passes the app-data file). */
  store?: ConnectorAuthOptions['store'];
  onPending?: (pending: PendingAuthorization) => void;
  onPendingResolved?: ConnectorAuthOptions['onPendingResolved'];
  onGrantsChanged?: ConnectorAuthOptions['onGrantsChanged'];
  /** Browser origins allowed to call /mcp directly (the Inspector's UI). Server-to-server clients send no Origin. */
  allowedOrigins?: readonly string[];
  /** Requests per minute per connector grant (token bucket). */
  ratePerMinute?: number;
  /** Close a session nobody used for this long (clients often never DELETE). Default 30 min. */
  sessionIdleMs?: number;
  /** Open sessions one connector may hold; the least recently used closes first. Default 8. */
  maxSessionsPerGrant?: number;
  /** Workspaces one connector may create in 24 h (default: Settings → Advanced → Max orchestration threads). */
  createWorkspaceCap?: () => number;
  log?: (line: string) => void;
};

export type McpHttpHandle = {
  /** Loopback origin (`http://127.0.0.1:<port>`). */
  origin: string;
  mcpUrl: string;
  auth: ConnectorAuth;
  /**
   * Also answer as this Mac's public `https://m-…` origin, for TLS connections
   * the edge tunnel hands to {@link McpHttpHandle.acceptConnection}.
   */
  setPublicOrigin(origin: string): void;
  /** A decrypted TLS socket from the edge tunnel (TLS ended on this Mac), and the client's address when the edge knows it. */
  acceptConnection(socket: Duplex, clientAddress?: string): void;
  sessionCount(): number;
  close(): Promise<void>;
};

type Session = { transport: StreamableHTTPServerTransport; server: McpServer; grantId: string; lastSeen: number };

const DAY_MS = 24 * 60 * 60 * 1000;

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

function html(res: ServerResponse, status: number, body: string, headers: Record<string, string> = {}): void {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    'x-frame-options': 'DENY',
    ...headers,
  });
  res.end(body);
}

const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function consentPage(p: PendingAuthorization, waitUrl: string): string {
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="2;url=${esc(waitUrl)}">
<title>Approve in Sideboard</title>
<body style="font:16px -apple-system,system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#123">
<h1 style="font-size:1.3rem">Approve on your Mac</h1>
<p><b>${esc(p.clientName)}</b>${p.verified ? '' : ' (name not verified)'} wants to use Sideboard on this Mac and will send you back to <b>${esc(p.redirectHost)}</b>. Access: ${esc(p.scopes.map((s) => (s === 'sideboard:write' ? 'start and steer agents' : 'see the board and chats')).join(', '))}.</p>
<p>Open Sideboard on this Mac. It shows the same code under <b>Needs you</b>. Approve it there if it matches:</p>
<p style="font:600 2rem ui-monospace,monospace;letter-spacing:.1em">${esc(p.code)}</p>
<p style="color:#567">This page continues by itself once you decide.</p>`;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new OAuthError('invalid_request', 'Body too large', 413);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const raw = await readBody(req);
  if ((req.headers['content-type'] ?? '').includes('application/json')) {
    const obj = JSON.parse(raw || '{}') as Record<string, unknown>;
    return new URLSearchParams(Object.entries(obj).map(([k, v]): [string, string] => [k, String(v)]));
  }
  return new URLSearchParams(raw);
}

function cookie(req: IncomingMessage, name: string): string | undefined {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

/** Tool names called in a JSON-RPC body (single message or batch). */
export function toolCalls(body: unknown): string[] {
  const msgs = Array.isArray(body) ? body : [body];
  const out: string[] = [];
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue;
    const { method, params } = m as { method?: unknown; params?: { name?: unknown } };
    if (method !== 'tools/call') continue;
    out.push(typeof params?.name === 'string' && params.name ? params.name : '(unnamed)');
  }
  return out;
}

/** Tool calls in a JSON-RPC body that change something (not readOnlyHint). */
export function writeToolCalls(body: unknown): string[] {
  return toolCalls(body).filter((name) => !SIDEBOARD_TOOL_ANNOTATIONS[name]?.readOnlyHint);
}

export async function startMcpHttpServer(opts: McpHttpOptions): Promise<McpHttpHandle> {
  const log = opts.log ?? (() => {});
  const sessions = new Map<string, Session>();
  const waitCookies = new Map<string, string>();
  const buckets = new TokenBuckets(opts.ratePerMinute ?? 120);
  const oauthLimit = new OAuthRateLimit();
  /** Tunnel sockets' client addresses (from the edge); a TLS socket over a stream has none of its own. */
  const clientAddresses = new WeakMap<object, string>();
  const creates = new Map<string, number[]>();
  const idleMs = opts.sessionIdleMs ?? 30 * 60 * 1000;
  const maxPerGrant = opts.maxSessionsPerGrant ?? 8;
  let origin = '';
  let publicOrigin = '';
  let publicHost = '';
  let auth: ConnectorAuth | null = null;
  let allowedHosts: Set<string> = new Set();

  const closeSession = (id: string) => {
    const s = sessions.get(id);
    if (!s) return;
    sessions.delete(id);
    void s.transport.close().catch(() => {});
    void s.server.close().catch(() => {});
  };
  const closeGrantSessions = (grantId: string) => {
    for (const [id, s] of sessions) if (s.grantId === grantId) closeSession(id);
    creates.delete(grantId);
  };
  const reaper = setInterval(() => {
    const cutoff = Date.now() - idleMs;
    for (const [id, s] of sessions) if (s.lastSeen < cutoff) closeSession(id);
    auth?.sweep(); // expired approval cards leave Needs you even if nobody looks
  }, Math.min(60_000, idleMs));
  reaper.unref();

  const prmUrl = (o: string) => `${o}/.well-known/oauth-protected-resource/mcp`;
  const challenge = (o: string, extra = '') =>
    `Bearer resource_metadata="${prmUrl(o)}", scope="${CONNECTOR_SCOPES.join(' ')}"${extra}`;

  const asMetadata = (origin: string) => ({
    issuer: origin,
    client_id_metadata_document_supported: true,
    authorization_endpoint: `${origin}/authorize`,
    token_endpoint: `${origin}/token`,
    registration_endpoint: `${origin}/register`,
    revocation_endpoint: `${origin}/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...CONNECTOR_SCOPES],
    authorization_response_iss_parameter_supported: true,
  });

  const prm = (origin: string) => ({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [...CONNECTOR_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'Sideboard',
  });

  async function handleMcp(req: IncomingMessage, res: ServerResponse, a: ConnectorAuth, o: string): Promise<void> {
    const reqOrigin = req.headers.origin;
    if (reqOrigin && !(opts.allowedOrigins ?? []).includes(reqOrigin)) {
      json(res, 403, { error: 'origin_not_allowed' });
      return;
    }
    const header = req.headers.authorization ?? '';
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const verified: VerifiedToken | null = token ? a.verify(token, `${o}/mcp`) : null;
    if (!verified) {
      json(res, 401, { error: 'invalid_token' }, {
        'www-authenticate': challenge(o, token ? ', error="invalid_token"' : ''),
      });
      return;
    }
    const wait = buckets.take(verified.grant.id);
    if (wait > 0) {
      json(res, 429, { error: 'rate_limited' }, { 'retry-after': String(wait) });
      return;
    }
    let body: unknown;
    if (req.method === 'POST') {
      const raw = await readBody(req);
      try {
        body = JSON.parse(raw);
      } catch {
        json(res, 400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
        return;
      }
      const writes = writeToolCalls(body);
      if (writes.length > 0 && !verified.scopes.includes('sideboard:write')) {
        json(res, 403, { error: 'insufficient_scope', tools: writes }, {
          'www-authenticate': `Bearer error="insufficient_scope", scope="sideboard:read sideboard:write", resource_metadata="${prmUrl(o)}"`,
        });
        return;
      }
      const createCount = toolCalls(body).filter((n) => n === 'create_workspace').length;
      if (createCount > 0) {
        const cap = Math.max(1, opts.createWorkspaceCap?.() ?? 5);
        const recent = (creates.get(verified.grant.id) ?? []).filter((t) => t > Date.now() - DAY_MS);
        if (recent.length + createCount > cap) {
          const text = `This assistant already created ${recent.length} workspaces in the last 24 hours (limit ${cap}, Settings → Advanced → Max orchestration threads). Send work to an existing workspace with send_to_chat, or ask the person to raise the limit.`;
          const id = !Array.isArray(body) && body && typeof body === 'object' ? (body as { id?: unknown }).id ?? null : null;
          if (Array.isArray(body)) json(res, 429, { error: 'workspace_cap', error_description: text });
          else json(res, 200, { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true } });
          return;
        }
        for (let i = 0; i < createCount; i += 1) recent.push(Date.now());
        creates.set(verified.grant.id, recent);
      }
    }
    const sid = req.headers['mcp-session-id'];
    const sessionId = Array.isArray(sid) ? sid[0] : sid;
    if (sessionId) {
      const s = sessions.get(sessionId);
      // A session belongs to the grant that opened it; another connector's token cannot ride it.
      if (!s || s.grantId !== verified.grant.id) {
        json(res, 404, { jsonrpc: '2.0', error: { code: -32001, message: 'Session not found' }, id: null });
        return;
      }
      s.lastSeen = Date.now();
      await s.transport.handleRequest(req, res, body);
      return;
    }
    if (req.method !== 'POST' || !isInitializeRequest(body)) {
      json(res, 400, { jsonrpc: '2.0', error: { code: -32000, message: 'Missing Mcp-Session-Id' }, id: null });
      return;
    }
    const server = await opts.createMcpServer();
    const grantId = verified.grant.id;
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        const mine = [...sessions].filter(([, s]) => s.grantId === grantId).sort(([, a], [, b]) => a.lastSeen - b.lastSeen);
        for (const [old] of mine.slice(0, Math.max(0, mine.length - maxPerGrant + 1))) closeSession(old);
        sessions.set(id, { transport, server, grantId, lastSeen: Date.now() });
        log(`session ${id.slice(0, 8)} opened for ${verified.grant.clientName}`);
      },
    });
    transport.onclose = () => {
      // The per-session server goes with its session (it holds tool state and timers).
      if (transport.sessionId) sessions.delete(transport.sessionId);
      void server.close().catch(() => {});
    };
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  /** `o` is the origin this request belongs to, decided by which server took the connection. */
  async function route(req: IncomingMessage, res: ServerResponse, o: string | null): Promise<void> {
    const a = auth!;
    if (!o) {
      // DNS rebinding: a web page that resolves its own name to 127.0.0.1 sends its own Host.
      json(res, 421, { error: 'misdirected_request' });
      return;
    }
    let path = '';
    try {
      // Inside the try: a target like `//` or `http://[` throws, and must be a 400, not a crash.
      const url = new URL(req.url ?? '/', o);
      path = url.pathname;
      // Before the body is read or anything is fetched, hashed, or written (see rate-limit.ts for the limits).
      const source = clientAddresses.get(req.socket) ?? req.socket.remoteAddress;
      const wait = OAUTH_RATE_LIMITED_PATHS.has(path) ? oauthLimit.take(path, o === origin ? 'loopback' : 'public', source) : 0;
      if (wait > 0) throw new OAuthError('temporarily_unavailable', `Too many requests. Try again in ${wait} s.`, 429, wait);
      if (req.method === 'GET' && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')) {
        json(res, 200, prm(o));
        return;
      }
      if (req.method === 'GET' && path === '/.well-known/oauth-authorization-server') {
        json(res, 200, asMetadata(o));
        return;
      }
      if (req.method === 'POST' && path === '/register') {
        const raw = await readBody(req);
        json(res, 201, a.registerClient(JSON.parse(raw || '{}') as Record<string, unknown>));
        return;
      }
      if (req.method === 'GET' && path === '/authorize') {
        const pending = await a.beginAuthorization(url.searchParams, o);
        const nonce = randomBytes(16).toString('base64url');
        waitCookies.set(pending.code, nonce);
        const waitUrl = `/authorize/wait?code=${encodeURIComponent(pending.code)}`;
        log(`connector "${pending.clientName}" (${pending.redirectHost}) asks for ${pending.scopes.join(' ')} — code ${pending.code}`);
        html(res, 200, consentPage(pending, waitUrl), {
          'set-cookie': `sb_wait=${nonce}; Path=/authorize; HttpOnly; SameSite=Lax${o.startsWith('https:') ? '; Secure' : ''}`,
        });
        return;
      }
      if (req.method === 'GET' && path === '/authorize/wait') {
        const code = url.searchParams.get('code') ?? '';
        const pending = a.pendingAuthorization(code);
        // Only the browser that started this request continues it.
        if (!pending || cookie(req, 'sb_wait') !== waitCookies.get(code)) {
          html(res, 400, '<!doctype html><p>This request expired. Start again from your assistant.</p>');
          return;
        }
        if (pending.redirectTo) {
          waitCookies.delete(code);
          a.forgetPending(code);
          res.writeHead(302, { location: pending.redirectTo, 'cache-control': 'no-store' });
          res.end();
          return;
        }
        html(res, 200, consentPage(pending, `/authorize/wait?code=${encodeURIComponent(code)}`));
        return;
      }
      if (req.method === 'POST' && path === '/token') {
        json(res, 200, await a.exchange(await readForm(req)));
        return;
      }
      if (req.method === 'POST' && path === '/revoke') {
        const form = await readForm(req);
        a.revokeToken(form.get('token') ?? '');
        json(res, 200, {});
        return;
      }
      if (path === '/mcp') {
        await handleMcp(req, res, a, o);
        return;
      }
      json(res, 404, { error: 'not_found' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ERR_INVALID_URL') {
        json(res, 400, { error: 'invalid_request', error_description: 'Malformed request target' });
        return;
      }
      if (err instanceof OAuthError) {
        const headers: Record<string, string> = err.retryAfter ? { 'retry-after': String(err.retryAfter) } : {};
        if (path === '/authorize') html(res, err.status, `<!doctype html><p>${esc(err.message)}</p>`, headers);
        else json(res, err.status, err.toJSON(), headers);
        return;
      }
      if (err instanceof SyntaxError) {
        json(res, 400, { error: 'invalid_request', error_description: 'Malformed JSON' });
        return;
      }
      log(`error on ${req.method} ${path}: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) json(res, 500, { error: 'server_error' });
    }
  }

  const hostOf = (req: IncomingMessage) => (req.headers.host ?? '').toLowerCase();
  // Loopback clients on this Mac.
  /** Never let a request's failure escape as an unhandled rejection (that would end the connector). */
  const serve = (req: IncomingMessage, res: ServerResponse, o: string | null) =>
    route(req, res, o).catch((err: unknown) => {
      log(`request failed: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) json(res, 500, { error: 'server_error' });
      else res.destroy();
    });
  const httpServer: Server = createServer((req, res) => {
    void serve(req, res, allowedHosts.has(hostOf(req)) ? origin : null);
  });
  // Decrypted connections from the edge tunnel: only this Mac's public name.
  const tunnelServer: Server = createServer((req, res) => {
    void serve(req, res, publicHost && hostOf(req) === publicHost ? publicOrigin : null);
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', () => resolve());
  });
  const { port } = httpServer.address() as AddressInfo;
  origin = `http://127.0.0.1:${port}`;
  allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  auth = new ConnectorAuth({
    resource: `${origin}/mcp`,
    redirectAllow: opts.redirectAllow,
    cimdHosts: opts.cimdHosts,
    fetchImpl: opts.fetchImpl,
    store: opts.store,
    onPending: opts.onPending,
    onPendingResolved: (code) => {
      // An expired request's browser page never comes back for its cookie.
      if (!auth?.pendingAuthorization(code)?.redirectTo) waitCookies.delete(code);
      opts.onPendingResolved?.(code);
    },
    onGrantsChanged: opts.onGrantsChanged,
    onRevoked: closeGrantSessions,
  });

  return {
    origin,
    mcpUrl: `${origin}/mcp`,
    auth,
    sessionCount: () => sessions.size,
    setPublicOrigin: (o) => {
      publicOrigin = o.replace(/\/$/, '');
      publicHost = new URL(publicOrigin).host.toLowerCase();
      auth!.setPublicResource(`${publicOrigin}/mcp`);
    },
    acceptConnection: (socket, clientAddress) => {
      if (clientAddress) clientAddresses.set(socket, clientAddress);
      tunnelServer.emit('connection', socket);
    },
    close: async () => {
      clearInterval(reaper);
      for (const s of sessions.values()) {
        await s.transport.close().catch(() => {});
        await s.server.close().catch(() => {});
      }
      sessions.clear();
      tunnelServer.closeAllConnections();
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
