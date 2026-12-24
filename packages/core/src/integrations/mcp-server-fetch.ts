/**
 * How Sideboard calls a registered remote MCP server: static header values
 * and the OAuth sign-in's token, re-read on every request, with one refresh
 * and retry on a 401. The agent proxy (agents/registered-mcp-proxy.ts) and
 * Test (mcp-server-test.ts) both go through {@link fetchWithSignIn}, so they
 * agree on which credential is current and when a sign-in is dead. The store
 * is a {@link VaultBackend}: the Mac's by default, the cloud host's vault on
 * the cloud host.
 */
import type { McpServerRecord } from '../store/mcp-servers.js';
import { isSecureCredentialUrl } from './mcp-oauth-secure.js';
import { mcpServerAccessToken } from './mcp-server-oauth.js';
import { macVaultBackend, type VaultBackend } from './mcp-vault-backend.js';

/** Thrown by a `check` that finds access withdrawn (the proxy answers 403). */
export class McpAccessWithdrawnError extends Error {}

/**
 * Where a request to this server goes, and with which credentials: the URL
 * and the version of its header values. A refresh of an OAuth token keeps
 * it; an edit of the URL or the header values (or, on the cloud host, any new
 * push of the server) changes it. A request bound to one destination is never
 * sent to another (#600 review).
 */
export function mcpDestination(record: Pick<McpServerRecord, 'url' | 'secretsVersion'>): string {
  return `${normalUrl(record.url ?? '')}\u0000${record.secretsVersion ?? ''}`;
}

function normalUrl(raw: string | URL): string {
  try {
    return new URL(String(raw)).href;
  } catch {
    return String(raw);
  }
}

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
  backend: VaultBackend = macVaultBackend,
): Promise<Response> {
  const current = () => {
    const record = backend.list().find((s) => s.id === id);
    if (!record) throw new McpAccessWithdrawnError('This MCP server was removed.');
    check?.(record);
    // The credentials read below are the current record's: they go only to the URL that record names.
    if (normalUrl(record.url ?? '') !== normalUrl(url)) throw new McpAccessWithdrawnError("This MCP server's address changed.");
    return record;
  };
  const send = (record: McpServerRecord, token: string | null) => {
    const headers = new Headers(init.headers);
    for (const [k, v] of Object.entries(backend.staticHeaders(record))) headers.set(k, v);
    // Right before the send, after the credentials were read: the record they came from is still the current one.
    const now = backend.list().find((s) => s.id === id);
    if (!now || mcpDestination(now) !== mcpDestination(record)) throw new McpAccessWithdrawnError("This MCP server's address or credentials changed.");
    // A token never rides plain http off this host.
    if (token && isSecureCredentialUrl(url)) headers.set('authorization', `Bearer ${token}`);
    return (backend.fetch ?? fetch)(url, { ...init, headers });
  };
  const token = await mcpServerAccessToken(current(), {}, backend);
  const res = await send(current(), token);
  if (res.status !== 401 || !token) return res;
  const fresh = await mcpServerAccessToken(current(), { force: true }, backend);
  if (!fresh) return res;
  await res.body?.cancel().catch(() => undefined);
  const record = current();
  const retry = await send(record, fresh);
  if (retry.status === 401 && record.oauth) backend.markNeedsSignIn(id, 'revoked', record.oauth.version);
  return retry;
}
