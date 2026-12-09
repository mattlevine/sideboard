import { readClaudeAccessToken } from '../agents/claude-usage-client.js';
import { httpFetch } from '../http/fetch.js';

/**
 * claude.ai connectors (Settings → Connectors on claude.ai / Claude Desktop).
 * Claude Code loads them as `claude.ai <display name>` and names their tools
 * `mcp__claude_ai_<display_name>__<tool>`. They never appear in
 * `~/.claude.json`, so the MCP Apps host lists them here and talks to each
 * one through Anthropic's MCP proxy with the same Claude login Claude Code
 * uses. Never log the token.
 */

export const CLAUDE_AI_MCP_SERVERS_URL = 'https://api.anthropic.com/v1/mcp_servers?limit=1000';
export const CLAUDE_AI_MCP_PROXY_URL = 'https://mcp-proxy.anthropic.com/v1/mcp/';
const BETA = 'mcp-servers-2025-12-04';
const LIST_TTL_MS = 5 * 60_000;
const LIST_ERROR_TTL_MS = 60_000;
const TOKEN_TTL_MS = 60_000;

export type ClaudeAiConnector = { id: string; displayName: string };

type FetchLike = (
  input: string,
  init?: { headers?: Record<string, string> },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

/** Same server key Claude Code uses: `claude.ai Scholar MCP` → `claude_ai_Scholar_MCP`. */
export function claudeAiConnectorServerName(displayName: string): string {
  return `claude.ai ${displayName}`.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function parseClaudeAiConnectorList(body: unknown): ClaudeAiConnector[] {
  const rec = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
  const rows = Array.isArray(rec.data) ? rec.data : [];
  const out: ClaudeAiConnector[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const r = row as Record<string, unknown>;
    const id = typeof r.id === 'string' ? r.id.trim() : '';
    const displayName = typeof r.display_name === 'string' ? r.display_name.trim() : '';
    if (!/^[A-Za-z0-9_-]+$/.test(id) || !displayName) continue;
    if (r.eligible === false || r.eligibility_reason === 'connected_with_error') continue;
    out.push({ id, displayName });
  }
  return out;
}

/** MCP host entries keyed by Claude Code's server name. Duplicate names keep the first row. */
export function claudeAiConnectorEntries(
  connectors: readonly ClaudeAiConnector[],
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const connector of connectors) {
    const name = claudeAiConnectorServerName(connector.displayName);
    if (out[name]) continue;
    out[name] = { type: 'claudeai-proxy', id: connector.id };
  }
  return out;
}

let tokenCache: { at: number; token: string | null } | null = null;

export async function claudeAiAccessToken(now = Date.now()): Promise<string | null> {
  if (tokenCache && now - tokenCache.at < TOKEN_TTL_MS) return tokenCache.token;
  const token = await readClaudeAccessToken().catch(() => null);
  tokenCache = { at: now, token };
  return token;
}

let listCache: { at: number; ttl: number; value: ClaudeAiConnector[] } | null = null;
let inflight: Promise<ClaudeAiConnector[]> | null = null;

export function resetClaudeAiConnectorsForTests(): void {
  listCache = null;
  inflight = null;
  tokenCache = null;
}

/** Connectors for the signed-in Claude account. Empty on any failure (API key auth, offline). */
export async function listClaudeAiConnectors(opts: {
  fetch?: FetchLike;
  readToken?: () => Promise<string | null>;
  now?: number;
} = {}): Promise<ClaudeAiConnector[]> {
  const now = opts.now ?? Date.now();
  if (listCache && now - listCache.at < listCache.ttl) return listCache.value;
  if (inflight) return inflight;
  const run = async (): Promise<ClaudeAiConnector[]> => {
    const token = await (opts.readToken ?? claudeAiAccessToken)();
    if (!token) {
      listCache = { at: now, ttl: LIST_ERROR_TTL_MS, value: [] };
      return [];
    }
    try {
      const fetchFn: FetchLike = opts.fetch ?? ((url, init) => httpFetch(url, init));
      const res = await fetchFn(CLAUDE_AI_MCP_SERVERS_URL, {
        headers: {
          authorization: `Bearer ${token}`,
          'anthropic-version': '2023-06-01',
          'anthropic-beta': BETA,
        },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const value = parseClaudeAiConnectorList(await res.json());
      listCache = { at: now, ttl: LIST_TTL_MS, value };
      return value;
    } catch (err) {
      console.error('[mcp-ui] claude.ai connectors:', err instanceof Error ? err.message : err);
      listCache = { at: now, ttl: LIST_ERROR_TTL_MS, value: listCache?.value ?? [] };
      return listCache.value;
    }
  };
  inflight = run().finally(() => {
    inflight = null;
  });
  return inflight;
}

/** Adds the current Claude login to every proxy request, so a refreshed token is picked up. */
export function claudeAiProxyFetch(
  readToken: () => Promise<string | null> = claudeAiAccessToken,
): typeof fetch {
  return async (input, init) => {
    const token = await readToken();
    if (!token) throw new Error('Sign in to Claude Code to use claude.ai connectors');
    const headers = new Headers(init?.headers);
    headers.set('authorization', `Bearer ${token}`);
    return fetch(input, { ...init, headers });
  };
}
