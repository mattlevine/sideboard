/**
 * How Sideboard calls a registered remote MCP server: static header values
 * and the OAuth sign-in's token, re-read on every request, with one refresh
 * and retry on a 401. The agent proxy (agents/registered-mcp-proxy.ts) and
 * Test (mcp-server-test.ts) both go through {@link fetchWithSignIn}, so they
 * agree on which credential is current and when a sign-in is dead.
 */
import { listMcpServers, resolveMcpServer, type McpServerRecord } from '../store/mcp-servers.js';
import { markMcpServerNeedsSignIn } from '../store/mcp-servers-oauth.js';
import { isSecureCredentialUrl } from './mcp-oauth-secure.js';
import { mcpServerAccessToken } from './mcp-server-oauth.js';

const staticHeaderCache = new Map<string, Record<string, string>>();

/** A server's static header values. A vault entry never changes under its version, so it is cached by version. */
function staticHeaders(record: McpServerRecord): Record<string, string> {
  if (!record.headerKeys) return {};
  const key = record.secretsVersion ? `${record.id}@${record.secretsVersion}` : null;
  const cached = key ? staticHeaderCache.get(key) : undefined;
  if (cached) return cached;
  const headers = resolveMcpServer(record).headers ?? {};
  if (key) {
    if (staticHeaderCache.size > 64) staticHeaderCache.clear();
    staticHeaderCache.set(key, headers);
  }
  return headers;
}

/** Thrown by a `check` that finds access withdrawn (the proxy answers 403). */
export class McpAccessWithdrawnError extends Error {}

/**
 * Fetch a registered remote server as Sideboard: its static header values
 * and the sign-in's access token (which wins over a static Authorization),
 * refreshed first when it is about to expire. Every request re-reads the
 * server's current record, so a token rotated by an earlier request (or by
 * the refresher) is the one sent, and `check` runs on that record right
 * before each send (the proxy's grant check). On a 401 with a sign-in: one
 * forced refresh and one retry; a second 401 means the grant is gone, so
 * the server shows Needs sign-in. The proxy and Test both call this.
 */
export async function fetchWithSignIn(
  id: string,
  url: string | URL,
  init: RequestInit = {},
  check?: (record: McpServerRecord) => void,
): Promise<Response> {
  const current = () => {
    const record = listMcpServers().find((s) => s.id === id);
    if (!record) throw new McpAccessWithdrawnError('This MCP server was removed.');
    check?.(record);
    return record;
  };
  const send = (record: McpServerRecord, token: string | null) => {
    const headers = new Headers(init.headers);
    for (const [k, v] of Object.entries(staticHeaders(record))) headers.set(k, v);
    // A token never rides plain http off this Mac.
    if (token && isSecureCredentialUrl(url)) headers.set('authorization', `Bearer ${token}`);
    return fetch(url, { ...init, headers });
  };
  const token = await mcpServerAccessToken(current());
  const res = await send(current(), token);
  if (res.status !== 401 || !token) return res;
  const fresh = await mcpServerAccessToken(current(), { force: true });
  if (!fresh) return res;
  await res.body?.cancel().catch(() => undefined);
  const record = current();
  const retry = await send(record, fresh);
  if (retry.status === 401 && record.oauth) markMcpServerNeedsSignIn(id, 'revoked', record.oauth.version);
  return retry;
}

