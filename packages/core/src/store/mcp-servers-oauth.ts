/**
 * OAuth sign-ins for remote registered MCP servers (Settings → Connectors →
 * MCP servers → Connect). The record carries {@link McpServerOAuthState}
 * (state, version, expiry: nothing secret); the tokens, client registration,
 * and authorization-server metadata are a vault entry of their own,
 * `<id>#oauth@<version>`, written before the list flips to it and pruned
 * after, like a server's env and header values (mcp-servers.ts).
 */
import { randomBytes } from 'node:crypto';
import {
  listMcpServers,
  mcpServerSecretsPath,
  oauthVaultKey,
  pruneVault,
  readVault,
  writeMcpServers,
  type McpServerRecord,
} from './mcp-servers.js';
import { writeSecureJson } from './secure-file.js';

/**
 * A remote server's OAuth sign-in, as the list shows it. `version` names the
 * vault entry (`<id>#oauth@<version>`) that holds the tokens; nothing here is
 * a secret.
 */
export interface McpServerOAuthState {
  /** `needs-auth`: refresh failed or the token was revoked; Connect again. */
  state: 'connected' | 'needs-auth';
  version: string;
  /** ISO time the access token expires, when the server said. */
  expiresAt?: string;
  scope?: string;
  /** Why it needs sign-in (redacted, short). */
  error?: string;
  /** ISO time of the last sign-in, refresh, or failure. */
  at: string;
}

/** What the vault keeps for a signed-in remote server. Never leaves the host process. */
export interface McpServerOAuthSecrets {
  accessToken: string;
  refreshToken?: string;
  tokenType?: string;
  /** Epoch ms. */
  expiresAt?: number;
  scope?: string;
  /** The registered (DCR) or URL-based (CIMD) client. */
  client: { client_id: string; client_secret?: string; [key: string]: unknown };
  authorizationServerUrl: string;
  /** RFC 8414 metadata, so a refresh needs no discovery. */
  metadata?: Record<string, unknown>;
  /** RFC 8707 resource the tokens were issued for. */
  resource?: string;
}

export function normalizeOAuth(raw: unknown): McpServerOAuthState | undefined {
  const o = raw as Partial<McpServerOAuthState> | null;
  if (!o || (o.state !== 'connected' && o.state !== 'needs-auth')) return undefined;
  if (typeof o.version !== 'string' || !/^[a-f0-9]{1,32}$/.test(o.version)) return undefined;
  return {
    state: o.state,
    version: o.version,
    ...(typeof o.expiresAt === 'string' ? { expiresAt: o.expiresAt } : {}),
    ...(typeof o.scope === 'string' && o.scope ? { scope: o.scope.slice(0, 500) } : {}),
    ...(typeof o.error === 'string' && o.error ? { error: o.error.slice(0, 300) } : {}),
    at: typeof o.at === 'string' ? o.at : new Date(0).toISOString(),
  };
}

export function normalizeOAuthSecrets(raw: unknown): McpServerOAuthSecrets | undefined {
  const o = raw as Partial<McpServerOAuthSecrets> | null;
  if (!o || typeof o.accessToken !== 'string' || !o.accessToken) return undefined;
  if (!o.client || typeof o.client.client_id !== 'string' || typeof o.authorizationServerUrl !== 'string') {
    return undefined;
  }
  return o as McpServerOAuthSecrets;
}

/** Entries never change under their version, so a read is cached by key (the proxy reads on every call). */
const oauthCache = new Map<string, McpServerOAuthSecrets>();

/** A signed-in server's tokens, or null (not connected, or the entry is gone). Host process only. */
export function readMcpServerOAuth(server: Pick<McpServerRecord, 'id' | 'oauth'>): McpServerOAuthSecrets | null {
  const key = oauthVaultKey(server);
  if (!key) return null;
  const cached = oauthCache.get(key);
  if (cached) return cached;
  const secrets = readVault()[key]?.oauth ?? null;
  if (secrets) {
    if (oauthCache.size > 64) oauthCache.clear();
    oauthCache.set(key, secrets);
  }
  return secrets;
}

/**
 * Store a sign-in or a refresh: the tokens go to a new vault entry first, then
 * one list write points the record at it (state `connected`, the new expiry),
 * then the old entry is pruned. Returns null when the server was removed, is
 * no longer remote, or its URL changed since `expectUrl` (a stale result).
 */
export function writeMcpServerOAuth(
  id: string,
  secrets: McpServerOAuthSecrets,
  expectUrl: string,
): McpServerRecord | null {
  const servers = listMcpServers();
  const current = servers.find((s) => s.id === id);
  if (!current || current.transport !== 'http' || current.url !== expectUrl) return null;
  const oauth: McpServerOAuthState = {
    state: 'connected',
    version: randomBytes(8).toString('hex'),
    ...(secrets.expiresAt ? { expiresAt: new Date(secrets.expiresAt).toISOString() } : {}),
    ...(secrets.scope ? { scope: secrets.scope } : {}),
    at: new Date().toISOString(),
  };
  const record: McpServerRecord = { ...current, oauth };
  const vault = readVault();
  vault[oauthVaultKey(record)!] = { oauth: secrets };
  writeSecureJson(mcpServerSecretsPath(), vault);
  // A fresh sign-in answers an earlier "needs sign-in" Test.
  if (record.status?.state === 'needs-auth') delete record.status;
  const next = writeMcpServers(servers.map((s) => (s.id === id ? record : s)));
  pruneVault(next, vault);
  return record;
}

/**
 * Refresh failed or the token was revoked: the list shows Needs sign-in and
 * Needs you offers Reconnect. The entry stays until a new Connect replaces
 * it, but the proxy and Test no longer use it.
 */
export function markMcpServerNeedsSignIn(id: string, error: string): McpServerRecord[] {
  const at = new Date().toISOString();
  const servers = listMcpServers();
  const current = servers.find((s) => s.id === id);
  if (!current?.oauth || current.oauth.state === 'needs-auth') return servers;
  const short = error.slice(0, 300);
  return writeMcpServers(
    servers.map((s) =>
      s.id === id
        ? {
            ...s,
            oauth: { ...s.oauth!, state: 'needs-auth', error: short, at },
            status: { state: 'needs-auth', error: short, at },
          }
        : s,
    ),
  );
}

/** Forget the sign-in (Disconnect). The vault entry is pruned with it. */
export function clearMcpServerOAuth(id: string): McpServerRecord[] {
  const next = writeMcpServers(
    listMcpServers().map((s) => {
      if (s.id !== id) return s;
      const { oauth: _oauth, ...rest } = s;
      return rest;
    }),
  );
  pruneVault(next);
  return next;
}
