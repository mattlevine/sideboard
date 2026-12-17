import { OAuthError } from '../../mcp/http/oauth-error.js';
import { TokenBuckets } from '../../mcp/http/rate-limit.js';
import type { CloudConnectorAuth, PendingConsent, VerifiedBearer } from './auth.js';
import type { ConnectorRequest, ConnectorResponse } from './ipc.js';
import { GRANTABLE_SCOPES, type CloudScope } from './policy.js';
import { callCloudTool, TOOL_ERRORS, toolsFor, type CloudToolAccess, CLOUD_TOOLS } from './tools.js';

/**
 * The cloud host's answer to every request the connector child forwards
 * (docs/system/self-hosted-cloud.md §17.1, §17.2). In order, for each request:
 *
 * 1. admission (R4): in hold, 503 with `Retry-After: 30`; nothing else runs;
 * 2. the `Host` must be the host's own `m-…` name (421 otherwise);
 * 3. OAuth metadata, DCR/CIMD, `/authorize` (a consent card for the phone),
 *    `/token` and `/revoke`, against the host's own grant store;
 * 4. `/mcp`: the bearer is verified here (token, grant, revocation log,
 *    resource), then scope per tool and project per target.
 *
 * MCP is served stateless over Streamable HTTP with JSON responses: no session
 * ids and no SSE, so a revoke can answer an in-flight `wait_for_turn` with 401.
 */

export const MCP_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'] as const;

export type ConnectorHttpDeps = {
  auth: CloudConnectorAuth;
  /** `https://m-….<zone>` (or the loopback origin a test serves); null until known. */
  origin(): string | null;
  /** R4 admission for kind `connector`; a response when denied. */
  denied(): ConnectorResponse | null;
  /** Project refs a new consent proposes. */
  consentProjects(): string[];
  /** Called once per new `/authorize`: the host raises the consent card. */
  onConsent(pending: PendingConsent): void;
  /** The tools' view of the host, limited to this grant's projects. */
  access(grant: VerifiedBearer['grant']): CloudToolAccess;
  /** An abort signal that fires when this grant is revoked or the host locks (§17.5). */
  track(grantId: string): { signal: AbortSignal; release(): void };
  audit(event: string, data: Record<string, string | number | boolean | null | string[]>): void;
  version: string;
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}): ConnectorResponse => ({
  status,
  headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  body: body === undefined ? '' : JSON.stringify(body),
});

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

const html = (status: number, body: string, headers: Record<string, string> = {}): ConnectorResponse => ({
  status,
  headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'",
    'x-frame-options': 'DENY',
    ...headers,
  },
  body,
});

function consentPage(p: PendingConsent, waitUrl: string): string {
  const access = p.scopes.map((s) => (s === 'cloud:write' ? 'create and steer cloud workspaces' : 'see cloud workspaces’ status')).join(', ');
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="2;url=${esc(waitUrl)}">
<title>Approve on your phone</title>
<body style="font:16px -apple-system,system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;color:#123">
<h1 style="font-size:1.3rem">Approve on your phone</h1>
<p>An app that calls itself <b>${esc(p.clientName)}</b>${p.verified ? '' : ' (name not verified)'} wants to use your Sideboard cloud and will send you back to <b>${esc(p.redirectHost)}</b>. Access: ${esc(access)}.</p>
<p>Open Sideboard on your phone. Under <b>Needs you</b>, pick the code you see here, then approve:</p>
<p style="font:600 2rem ui-monospace,monospace;letter-spacing:.1em">${esc(p.shortCode)}</p>
<p style="color:#567">This page continues by itself once you decide.</p>`;
}

function cookie(header: string | undefined, name: string): string | undefined {
  for (const part of (header ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return v.join('=');
  }
  return undefined;
}

function form(req: ConnectorRequest): URLSearchParams {
  if ((req.headers['content-type'] ?? '').includes('application/json')) {
    const obj = JSON.parse(req.body || '{}') as Record<string, unknown>;
    return new URLSearchParams(Object.entries(obj).map(([k, v]): [string, string] => [k, String(v)]));
  }
  return new URLSearchParams(req.body);
}

type Rpc = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };

export function createConnectorHttp(deps: ConnectorHttpDeps): (req: ConnectorRequest) => Promise<ConnectorResponse> {
  const buckets = new TokenBuckets(120);

  const prmUrl = (o: string) => `${o}/.well-known/oauth-protected-resource/mcp`;
  const challenge = (o: string, extra = '') => `Bearer resource_metadata="${prmUrl(o)}", scope="${GRANTABLE_SCOPES.join(' ')}"${extra}`;

  const asMetadata = (o: string) => ({
    issuer: o,
    client_id_metadata_document_supported: true,
    authorization_endpoint: `${o}/authorize`,
    token_endpoint: `${o}/token`,
    registration_endpoint: `${o}/register`,
    revocation_endpoint: `${o}/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    revocation_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [...GRANTABLE_SCOPES],
    authorization_response_iss_parameter_supported: true,
  });

  async function mcp(req: ConnectorRequest, o: string): Promise<ConnectorResponse> {
    if (req.headers.origin) return json(403, { error: 'origin_not_allowed' });
    const header = req.headers.authorization ?? '';
    const token = /^bearer\s+/i.test(header) ? header.replace(/^bearer\s+/i, '').trim() : '';
    const verified = deps.auth.verify(token, `${o}/mcp`);
    if (!verified) return json(401, { error: 'invalid_token' }, { 'www-authenticate': challenge(o, token ? ', error="invalid_token"' : '') });
    const wait = buckets.take(verified.grant.id);
    if (wait > 0) return json(429, { error: 'rate_limited' }, { 'retry-after': String(wait) });
    // Stateless JSON responses only: no stream to open, no session to end.
    if (req.method !== 'POST') return json(405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }, { allow: 'POST' });
    let msg: Rpc;
    try {
      msg = JSON.parse(req.body) as Rpc;
    } catch {
      return json(400, { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
    }
    if (Array.isArray(msg) || !msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return json(400, { jsonrpc: '2.0', error: { code: -32600, message: 'Invalid request' }, id: null });
    }
    const grant = verified.grant;
    const principal = `connector:${grant.id}`;
    // A notification (no id) gets 202 and no body.
    if (msg.id === undefined || msg.id === null) {
      deps.audit('connector-request', { grant: grant.id, method: String(msg.method).slice(0, 64) });
      return { status: 202, headers: { 'cache-control': 'no-store' }, body: '' };
    }
    const id = typeof msg.id === 'string' || typeof msg.id === 'number' ? msg.id : null;
    const reply = (result: unknown) => json(200, { jsonrpc: '2.0', id, result });
    const rpcError = (code: number, message: string) => json(200, { jsonrpc: '2.0', id, error: { code, message } });
    const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
    switch (msg.method) {
      case 'initialize': {
        deps.audit('connector-request', { grant: grant.id, method: 'initialize' });
        const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
        const protocolVersion = (MCP_PROTOCOL_VERSIONS as readonly string[]).includes(asked) ? asked : MCP_PROTOCOL_VERSIONS[0];
        return reply({
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'sideboard-cloud', version: deps.version },
          instructions:
            'Sideboard (cloud): your cloud workspaces, which run while the person’s Mac is off. Create workspaces, send them work, wait for turns (status only), and ask the person to approve merges and archives on their phone.',
        });
      }
      case 'ping':
        return reply({});
      case 'tools/list':
        deps.audit('connector-request', { grant: grant.id, method: 'tools/list' });
        return reply({ tools: toolsFor(verified.scopes).map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations })) });
      case 'tools/call': {
        const name = typeof params.name === 'string' ? params.name : '';
        const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? (params.arguments as Record<string, unknown>) : {};
        const def = CLOUD_TOOLS.find((t) => t.name === name);
        if (!def) {
          deps.audit('connector-call', { grant: grant.id, principal, tool: name.slice(0, 64), outcome: 'unknown-tool' });
          return rpcError(-32602, 'Unknown tool');
        }
        if (!verified.scopes.includes(def.scope)) {
          deps.audit('connector-call', { grant: grant.id, principal, tool: name, outcome: 'insufficient-scope' });
          return json(403, { error: 'insufficient_scope' }, { 'www-authenticate': `Bearer error="insufficient_scope", scope="${def.scope}", resource_metadata="${prmUrl(o)}"` });
        }
        const tracked = deps.track(grant.id);
        try {
          const access = deps.access(grant);
          const call = callCloudTool(name, args, access, tracked.signal);
          // A revoke answers at once (§17.5): the call's committed effect and receipt stand; the response is a 401.
          const revoked = new Promise<'revoked'>((resolve) => {
            if (tracked.signal.aborted) resolve('revoked');
            tracked.signal.addEventListener('abort', () => resolve('revoked'), { once: true });
          });
          const result = await Promise.race([call, revoked]);
          if (result === 'revoked' || !deps.auth.live(grant.id)) {
            call.catch(() => {});
            deps.audit('connector-call', { grant: grant.id, principal, tool: name, outcome: 'revoked' });
            return json(401, { error: 'invalid_token', error_description: TOOL_ERRORS.revoked }, { 'www-authenticate': challenge(o, ', error="invalid_token"') });
          }
          deps.audit('connector-call', {
            grant: grant.id,
            principal,
            tool: name,
            outcome: result.ok ? 'ok' : result.error,
            workspace: typeof args.workspaceId === 'string' ? args.workspaceId.slice(0, 64) : null,
          });
          if (!result.ok) return reply({ content: [{ type: 'text', text: TOOL_ERRORS[result.error] }], isError: true });
          return reply({ content: [{ type: 'text', text: JSON.stringify(result.structured) }], structuredContent: result.structured });
        } finally {
          tracked.release();
        }
      }
      default:
        deps.audit('connector-request', { grant: grant.id, method: String(msg.method).slice(0, 64) });
        return rpcError(-32601, 'Method not found');
    }
  }

  return async (req) => {
    const refused = deps.denied();
    if (refused) return refused;
    const o = deps.origin();
    const hostHeader = (req.headers.host ?? '').toLowerCase();
    if (!o || hostHeader !== new URL(o).host.toLowerCase()) return json(421, { error: 'misdirected_request' });
    let path = '';
    try {
      const url = new URL(req.path, o);
      path = url.pathname;
      if (req.method === 'GET' && (path === '/.well-known/oauth-protected-resource' || path === '/.well-known/oauth-protected-resource/mcp')) {
        return json(200, { resource: `${o}/mcp`, authorization_servers: [o], scopes_supported: [...GRANTABLE_SCOPES], bearer_methods_supported: ['header'], resource_name: 'Sideboard (cloud)' });
      }
      if (req.method === 'GET' && path === '/.well-known/oauth-authorization-server') return json(200, asMetadata(o));
      if (req.method === 'POST' && path === '/register') return json(201, deps.auth.registerClient(JSON.parse(req.body || '{}') as Record<string, unknown>));
      if (req.method === 'GET' && path === '/authorize') {
        const pending = await deps.auth.beginAuthorization(url.searchParams, o, deps.consentProjects());
        deps.onConsent(pending);
        const waitUrl = `/authorize/wait?request=${encodeURIComponent(pending.authRequestId)}`;
        return html(200, consentPage(pending, waitUrl), { 'set-cookie': `sb_wait=${pending.waitNonce}; Path=/authorize; HttpOnly; SameSite=Lax${o.startsWith('https:') ? '; Secure' : ''}` });
      }
      if (req.method === 'GET' && path === '/authorize/wait') {
        const id = url.searchParams.get('request') ?? '';
        const pending = deps.auth.consent(id);
        // Only the browser that started this request continues it.
        if (!pending || !deps.auth.waitMatches(pending, cookie(req.headers.cookie, 'sb_wait'))) return html(400, '<!doctype html><p>This request expired. Start again from your assistant.</p>');
        if (pending.redirectTo) {
          deps.auth.forgetConsent(id);
          return { status: 302, headers: { location: pending.redirectTo, 'cache-control': 'no-store' }, body: '' };
        }
        return html(200, consentPage(pending, `/authorize/wait?request=${encodeURIComponent(id)}`));
      }
      if (req.method === 'POST' && path === '/token') return json(200, await deps.auth.exchange(form(req)));
      if (req.method === 'POST' && path === '/revoke') {
        deps.auth.revokeToken(form(req).get('token') ?? '');
        return json(200, {});
      }
      if (path === '/mcp') return await mcp(req, o);
      return json(404, { error: 'not_found' });
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ERR_INVALID_URL') return json(400, { error: 'invalid_request', error_description: 'Malformed request target' });
      if (err instanceof OAuthError) {
        const headers: Record<string, string> = err.retryAfter ? { 'retry-after': String(err.retryAfter) } : {};
        if (path === '/authorize') return html(err.status, `<!doctype html><p>${esc(err.message)}</p>`, headers);
        return json(err.status, err.toJSON(), headers);
      }
      if (err instanceof SyntaxError) return json(400, { error: 'invalid_request', error_description: 'Malformed JSON' });
      deps.audit('connector-error', { path: path.slice(0, 64) });
      return json(500, { error: 'server_error' });
    }
  };
}

export type { CloudScope };
