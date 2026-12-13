import type { ConnectorGrant, ConnectorScope, PendingAuthorization } from './connector-auth.js';

/**
 * What the HTTP MCP child and its parent (desktop main or `sideboard serve`)
 * say over the child's IPC channel, and what the desktop UI shows. Types and
 * pure mappers only, so the renderer can import them.
 */

/** A request waiting for the person, as the Needs you card shows it. No PKCE or redirect secrets. */
export type ConnectorPendingView = {
  code: string;
  clientName: string;
  /** The name came from a metadata document on a known assistant's host. */
  verified: boolean;
  redirectHost: string;
  scopes: ConnectorScope[];
  createdAt: number;
};

/** One connected assistant in Settings → Remote → Assistants. */
export type ConnectorGrantView = {
  id: string;
  clientName: string;
  verified: boolean;
  redirectHost: string;
  scopes: ConnectorScope[];
  createdAt: number;
  lastUsedAt?: number;
};

export type ConnectorChildMessage =
  | { type: 'listening'; mcpUrl: string; grants: ConnectorGrantView[] }
  | { type: 'pending'; pending: ConnectorPendingView }
  | { type: 'pending_resolved'; code: string }
  | { type: 'grants'; grants: ConnectorGrantView[] }
  | { type: 'error'; message: string };

export type ConnectorParentMessage =
  | { type: 'approve'; code: string }
  | { type: 'deny'; code: string }
  | { type: 'revoke'; grantId: string };

export type ConnectorHostStatus = {
  state: 'off' | 'starting' | 'listening' | 'error';
  /** `http://127.0.0.1:<port>/mcp` once listening. */
  mcpUrl: string | null;
  error: string | null;
  pending: ConnectorPendingView[];
  grants: ConnectorGrantView[];
};

export function pendingView(p: PendingAuthorization): ConnectorPendingView {
  return {
    code: p.code,
    clientName: p.clientName,
    verified: p.verified,
    redirectHost: p.redirectHost,
    scopes: p.scopes,
    createdAt: p.createdAt,
  };
}

export function grantView(g: ConnectorGrant): ConnectorGrantView {
  return {
    id: g.id,
    clientName: g.clientName,
    verified: g.verified,
    redirectHost: g.redirectHost,
    scopes: g.scopes,
    createdAt: g.createdAt,
    ...(g.lastUsedAt ? { lastUsedAt: g.lastUsedAt } : {}),
  };
}

/** Plain words for the consent card and the Assistants list. */
export function connectorScopeLabel(scopes: readonly ConnectorScope[]): string {
  return scopes.includes('sideboard:write') ? 'See the board and chats, start and steer agents' : 'See the board and chats';
}
