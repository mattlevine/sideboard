import { randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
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

/**
 * SPIKE (not wired into the app): Sideboard's MCP over Streamable HTTP for a
 * cloud assistant, with the OAuth authorization server in the same process.
 *
 * One origin serves both roles so a relay in front of it can be a dumb TLS
 * pipe: protected resource metadata (RFC 9728), AS metadata (RFC 8414), DCR,
 * a consent page that waits for the person to approve on the Mac, `/token`,
 * `/revoke`, and `/mcp`. `/mcp` only ever serves the external profile
 * (`createSideboardMcpServer({ profile: 'external' })` in `run-http.ts`); the
 * caller passes the factory so tests can count sessions.
 */

const MAX_BODY_BYTES = 1024 * 1024;

export type McpHttpOptions = {
  /** Bind address. Loopback unless a tunnel terminates TLS on this Mac. */
  host?: string;
  port?: number;
  /** Public origin clients see (e.g. https://m-abc.mcp.sideboard.build). Default: the bound loopback origin. */
  publicOrigin?: string;
  /** A fresh MCP server per session, already narrowed to the external profile. */
  createMcpServer: () => Promise<McpServer>;
  redirectAllow?: ConnectorAuthOptions['redirectAllow'];
  onPending?: (pending: PendingAuthorization) => void;
  /** Browser origins allowed to call /mcp directly (the Inspector's UI). Server-to-server clients send no Origin. */
  allowedOrigins?: readonly string[];
  /** Requests per minute per connector grant (token bucket). */
  ratePerMinute?: number;
  log?: (line: string) => void;
};

export type McpHttpHandle = {
  origin: string;
  mcpUrl: string;
  auth: ConnectorAuth;
  sessionCount(): number;
  close(): Promise<void>;
};

type Session = { transport: StreamableHTTPServerTransport; server: McpServer; grantId: string };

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
<p><b>${esc(p.clientName)}</b> (sends you back to <b>${esc(p.redirectHost)}</b>) wants to use Sideboard on this Mac: ${esc(p.scopes.join(', '))}.</p>
<p>Sideboard shows the same code under <b>Needs you</b>. Approve it there if it matches:</p>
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

/** Tool calls in a JSON-RPC body that change something (not readOnlyHint). */
export function writeToolCalls(body: unknown): string[] {
  const msgs = Array.isArray(body) ? body : [body];
  const out: string[] = [];
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue;
    const { method, params } = m as { method?: unknown; params?: { name?: unknown } };
    if (method !== 'tools/call') continue;
    const name = typeof params?.name === 'string' ? params.name : '';
    if (!SIDEBOARD_TOOL_ANNOTATIONS[name]?.readOnlyHint) out.push(name || '(unnamed)');
  }
  return out;
}

class Buckets {
  private readonly rows = new Map<string, { tokens: number; at: number }>();
  constructor(private readonly perMinute: number) {}
  /** Seconds to wait, or 0 when this request may pass. */
  take(key: string, now = Date.now()): number {
    const cap = Math.max(1, Math.ceil(this.perMinute / 2));
    const row = this.rows.get(key) ?? { tokens: cap, at: now };
    row.tokens = Math.min(cap, row.tokens + ((now - row.at) / 60_000) * this.perMinute);
    row.at = now;
    this.rows.set(key, row);
    if (row.tokens < 1) return Math.ceil(((1 - row.tokens) / this.perMinute) * 60);
    row.tokens -= 1;
    return 0;
  }
}

export async function startMcpHttpServer(opts: McpHttpOptions): Promise<McpHttpHandle> {
  const log = opts.log ?? (() => {});
  const sessions = new Map<string, Session>();
  const waitCookies = new Map<string, string>();
  const buckets = new Buckets(opts.ratePerMinute ?? 120);
  let origin = '';
  let auth: ConnectorAuth | null = null;
  let allowedHosts: Set<string> = new Set();

  const closeGrantSessions = (grantId: string) => {
    for (const [id, s] of sessions) {
      if (s.grantId !== grantId) continue;
      sessions.delete(id);
      void s.transport.close();
      void s.server.close();
    }
  };

  const prmUrl = () => `${origin}/.well-known/oauth-protected-resource/mcp`;
  const challenge = (extra = '') =>
    `Bearer resource_metadata="${prmUrl()}", scope="${CONNECTOR_SCOPES.join(' ')}"${extra}`;

  const asMetadata = () => ({
    issuer: origin,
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

  const prm = () => ({
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [...CONNECTOR_SCOPES],
    bearer_methods_supported: ['header'],
    resource_name: 'Sideboard',
  });

  async function handleMcp(req: IncomingMessage, res: ServerResponse, a: ConnectorAuth): Promise<void> {
    const reqOrigin = req.headers.origin;
    if (reqOrigin && !(opts.allowedOrigins ?? []).includes(reqOrigin)) {
      json(res, 403, { error: 'origin_not_allowed' });
      return;
    }
    const header = req.headers.authorization ?? '';
    const token = header.toLowerCase().startsWith('bearer ') ? header.slice(7).trim() : '';
    const verified: VerifiedToken | null = token ? a.verify(token) : null;
    if (!verified) {
      json(res, 401, { error: 'invalid_token' }, {
        'www-authenticate': challenge(token ? ', error="invalid_token"' : ''),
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
          'www-authenticate': `Bearer error="insufficient_scope", scope="sideboard:read sideboard:write", resource_metadata="${prmUrl()}"`,
        });
        return;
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
        sessions.set(id, { transport, server, grantId });
        log(`session ${id.slice(0, 8)} opened for ${verified.grant.clientName}`);
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const a = auth!;
    const host = (req.headers.host ?? '').toLowerCase();
    if (!allowedHosts.has(host)) {
      // DNS rebinding: a web page that resolves its own name to 127.0.0.1 sends its own Host.
      json(res, 421, { error: 'misdirected_request' });
      return;
    }
    const url = new URL(req.url ?? '/', origin);
    const path = url.pathname;
    try {
      if (req.method === 'GET' && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')) {
        json(res, 200, prm());
        return;
      }
      if (req.method === 'GET' && path === '/.well-known/oauth-authorization-server') {
        json(res, 200, asMetadata());
        return;
      }
      if (req.method === 'POST' && path === '/register') {
        const raw = await readBody(req);
        json(res, 201, a.registerClient(JSON.parse(raw || '{}') as Record<string, unknown>));
        return;
      }
      if (req.method === 'GET' && path === '/authorize') {
        const pending = a.beginAuthorization(url.searchParams);
        const nonce = randomBytes(16).toString('base64url');
        waitCookies.set(pending.code, nonce);
        const waitUrl = `/authorize/wait?code=${encodeURIComponent(pending.code)}`;
        log(`connector "${pending.clientName}" (${pending.redirectHost}) asks for ${pending.scopes.join(' ')} — code ${pending.code}`);
        html(res, 200, consentPage(pending, waitUrl), {
          'set-cookie': `sb_wait=${nonce}; Path=/authorize; HttpOnly; SameSite=Lax${origin.startsWith('https:') ? '; Secure' : ''}`,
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
          res.writeHead(302, { location: pending.redirectTo, 'cache-control': 'no-store' });
          res.end();
          return;
        }
        html(res, 200, consentPage(pending, `/authorize/wait?code=${encodeURIComponent(code)}`));
        return;
      }
      if (req.method === 'POST' && path === '/token') {
        json(res, 200, a.exchange(await readForm(req)));
        return;
      }
      if (req.method === 'POST' && path === '/revoke') {
        const form = await readForm(req);
        a.revokeToken(form.get('token') ?? '');
        json(res, 200, {});
        return;
      }
      if (path === '/mcp') {
        await handleMcp(req, res, a);
        return;
      }
      json(res, 404, { error: 'not_found' });
    } catch (err) {
      if (err instanceof OAuthError) {
        if (path === '/authorize') html(res, err.status, `<!doctype html><p>${esc(err.message)}</p>`);
        else json(res, err.status, err.toJSON());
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

  const httpServer: Server = createServer((req, res) => {
    void route(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(opts.port ?? 0, opts.host ?? '127.0.0.1', () => resolve());
  });
  const { port } = httpServer.address() as AddressInfo;
  origin = (opts.publicOrigin ?? `http://127.0.0.1:${port}`).replace(/\/$/, '');
  allowedHosts = new Set([new URL(origin).host, `127.0.0.1:${port}`, `localhost:${port}`]);
  auth = new ConnectorAuth({
    resource: `${origin}/mcp`,
    redirectAllow: opts.redirectAllow,
    onPending: opts.onPending,
    onRevoked: closeGrantSessions,
  });

  return {
    origin,
    mcpUrl: `${origin}/mcp`,
    auth,
    sessionCount: () => sessions.size,
    close: async () => {
      for (const s of sessions.values()) {
        await s.transport.close().catch(() => {});
        await s.server.close().catch(() => {});
      }
      sessions.clear();
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}
