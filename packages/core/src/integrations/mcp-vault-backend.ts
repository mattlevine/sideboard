/**
 * Where a registered remote MCP server's record and credentials live, for
 * #579's broker (the proxy, {@link fetchWithSignIn}, and the OAuth refresh).
 * The broker code is one copy; the store under it is this interface
 * (docs/system/self-hosted-cloud.md §13, S3):
 *
 * - {@link macVaultBackend}: the Mac. `mcp-servers.json` and the
 *   Keychain-keyed `mcp-server-secrets.json` (store/mcp-servers*.ts). Every
 *   default argument in the broker is this one, so the Mac path is unchanged.
 * - The cloud host's backend (cloud/host/mcp-vault.ts): the sealed cloud
 *   vault, holding servers the Mac pushed with "Also in my cloud" and the
 *   cloud host's own OAuth grant for each (§6.2: one grant per host).
 *
 * Nothing here returns a value to an agent. Header values and tokens are read
 * by the broker in the host process only.
 */
import { listMcpServers, mcpServerAllowedFor, onMcpServersChanged, resolveMcpServer, type McpServerRecord } from '../store/mcp-servers.js';
import {
  markMcpServerNeedsSignIn,
  readMcpServerOAuth,
  writeMcpServerOAuth,
  type McpOAuthErrorKind,
  type McpOAuthWriteExpect,
  type McpServerOAuthSecrets,
} from '../store/mcp-servers-oauth.js';

export interface VaultBackend {
  /** `mac` or `cloud`: keys in-flight refreshes, so two hosts' grants never share one. */
  readonly id: string;
  /** How this host reaches a server and its authorization server; unset: `fetch`. The cloud host's refuses local and private addresses. */
  readonly fetch?: typeof fetch;
  /** Every registered server (records carry key names and versions, never values). */
  list(): McpServerRecord[];
  /** Called after every change to the list or to a server's credentials. */
  onChanged(listener: (servers: McpServerRecord[]) => void): () => void;
  /** Is this server available to a launch bound to `project` (`null`: no registered project)? */
  allowedFor(record: McpServerRecord, project: string | null): boolean;
  /** The server's static header values. */
  staticHeaders(record: McpServerRecord): Record<string, string>;
  /** The current OAuth grant for this host, or null. */
  readOAuth(record: Pick<McpServerRecord, 'id' | 'oauth'>): McpServerOAuthSecrets | null;
  /** Store a refreshed grant; compare-and-swap on `expect` (null: the server changed meanwhile). */
  writeOAuth(id: string, secrets: McpServerOAuthSecrets, expect: McpOAuthWriteExpect): McpServerRecord | null;
  /** The grant `version` failed for good: show Needs sign-in. */
  markNeedsSignIn(id: string, kind: McpOAuthErrorKind, version: string): void;
}

const staticHeaderCache = new Map<string, Record<string, string>>();

/** The Mac's store, exactly as #579 shipped it. */
export const macVaultBackend: VaultBackend = {
  id: 'mac',
  list: () => listMcpServers(),
  onChanged: (listener) => onMcpServersChanged(listener),
  allowedFor: (record, project) => mcpServerAllowedFor(record, project),
  staticHeaders(record) {
    if (!record.headerKeys) return {};
    // A vault entry never changes under its version, so it is cached by version.
    const key = record.secretsVersion ? `${record.id}@${record.secretsVersion}` : null;
    const cached = key ? staticHeaderCache.get(key) : undefined;
    if (cached) return cached;
    const headers = resolveMcpServer(record).headers ?? {};
    if (key) {
      if (staticHeaderCache.size > 64) staticHeaderCache.clear();
      staticHeaderCache.set(key, headers);
    }
    return headers;
  },
  readOAuth: (record) => readMcpServerOAuth(record),
  writeOAuth: (id, secrets, expect) => writeMcpServerOAuth(id, secrets, expect),
  markNeedsSignIn: (id, kind, version) => void markMcpServerNeedsSignIn(id, kind, version),
};
