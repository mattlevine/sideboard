/** Who may sign in to the HTTP MCP connector, and with what (pure rules; `connector-auth.ts` applies them). */

export const CONNECTOR_SCOPES = ['sideboard:read', 'sideboard:write'] as const;
export type ConnectorScope = (typeof CONNECTOR_SCOPES)[number];

/** Hosted assistants' OAuth callbacks. Loopback (Claude Code, the Inspector) is always allowed. */
export const DEFAULT_REDIRECT_ALLOW: readonly string[] = [
  'https://claude.ai/api/mcp/auth_callback',
  'https://claude.com/api/mcp/auth_callback',
  'https://chatgpt.com/connector_platform_oauth_redirect',
  'https://chatgpt.com/connector/oauth/*',
];

/** Hosts whose Client ID Metadata Documents this Mac will fetch (no arbitrary URLs: that would be SSRF). */
export const DEFAULT_CIMD_HOSTS: readonly string[] = ['claude.ai', 'claude.com', 'chatgpt.com', 'openai.com'];

export function isLoopbackRedirect(uri: URL): boolean {
  return uri.protocol === 'http:' && (uri.hostname === '127.0.0.1' || uri.hostname === 'localhost' || uri.hostname === '[::1]');
}

export function redirectAllowed(raw: string, allow: readonly string[]): boolean {
  let uri: URL;
  try {
    uri = new URL(raw);
  } catch {
    return false;
  }
  if (uri.hash) return false;
  if (isLoopbackRedirect(uri)) return true;
  if (uri.protocol !== 'https:') return false;
  const bare = `${uri.origin}${uri.pathname}`;
  return allow.some((rule) => (rule.endsWith('/*') ? bare.startsWith(rule.slice(0, -1)) : bare === rule));
}

/**
 * This server authenticates clients one way: `none` (public client + PKCE).
 * A client qualifies when its metadata names `none` in either field. A CIMD
 * document may prefer another method in the single `token_endpoint_auth_method`
 * and still list `none` in `token_endpoint_auth_methods_supported` — ChatGPT's
 * does (`private_key_jwt`, supported `["none", "private_key_jwt"]`).
 */
export function acceptsPublicClient(meta: Record<string, unknown>): boolean {
  const method = meta.token_endpoint_auth_method;
  const supported = meta.token_endpoint_auth_methods_supported;
  if (method === 'none' || (Array.isArray(supported) && supported.includes('none'))) return true;
  return method === undefined && !Array.isArray(supported);
}

/** A client_id that is a CIMD URL on a known assistant's host (https, with a path). */
export function cimdUrl(clientId: string, hosts: readonly string[]): URL | null {
  if (!clientId.startsWith('https://')) return null;
  try {
    const url = new URL(clientId);
    if (url.pathname === '/' || url.username || url.password || url.port || url.hash) return null;
    const host = url.hostname.toLowerCase();
    return hosts.some((h) => host === h || host.endsWith(`.${h}`)) ? url : null;
  } catch {
    return null;
  }
}
