import { OAuthError } from './oauth-error.js';

/**
 * Bounds on what an unauthenticated caller can make this Mac hold. `/register`
 * and `/authorize` are reachable from the public internet through the edge
 * tunnel, so registered clients and pending approval cards (each one a Needs
 * you card and a macOS notification) are capped. The rate limit in
 * `rate-limit.ts` slows a flood; these caps bound what it leaves behind.
 */
export const CONNECTOR_LIMITS = {
  /** A registered client (DCR or CIMD) nobody holds a grant for goes after a day. */
  unusedClientTtlMs: 24 * 60 * 60 * 1000,
  /** Stored clients at most. The oldest unused go first; a client with a grant never goes. */
  maxClients: 200,
  /** Approval cards waiting on the Mac for one client, and in all. Each expires after 10 minutes. */
  maxPendingPerClient: 2,
  maxPendingTotal: 10,
} as const;

type ClientAge = { client_id: string; client_id_issued_at: number };

/**
 * Client ids to drop: unused clients past their TTL, then the oldest unused
 * until `incoming` more fit under the cap. `inUse` holds clients with a grant,
 * a pending request, or an unredeemed code.
 */
export function clientsToEvict(
  clients: readonly ClientAge[],
  inUse: ReadonlySet<string>,
  now: number,
  incoming = 0,
  limits: Pick<typeof CONNECTOR_LIMITS, 'unusedClientTtlMs' | 'maxClients'> = CONNECTOR_LIMITS,
): string[] {
  const unused = clients.filter((c) => !inUse.has(c.client_id)).sort((a, b) => a.client_id_issued_at - b.client_id_issued_at);
  // Oldest first, so the expired ones are a prefix.
  const expired = unused.filter((c) => now - c.client_id_issued_at * 1000 > limits.unusedClientTtlMs).length;
  const over = clients.length + incoming - limits.maxClients;
  return unused.slice(0, Math.max(expired, over)).map((c) => c.client_id);
}

/**
 * Refuse a new approval card when the client or the Mac already has its share
 * waiting. Refusing, not evicting: the person may be reading the older card.
 */
export function pendingCapError(
  pending: Iterable<{ clientId: string; status: string }>,
  clientId: string,
  limits: Pick<typeof CONNECTOR_LIMITS, 'maxPendingPerClient' | 'maxPendingTotal'> = CONNECTOR_LIMITS,
): OAuthError | null {
  let total = 0;
  let mine = 0;
  for (const p of pending) {
    if (p.status !== 'pending') continue;
    total += 1;
    if (p.clientId === clientId) mine += 1;
  }
  if (mine >= limits.maxPendingPerClient) {
    return new OAuthError('temporarily_unavailable', 'This app already has sign-in requests waiting on the Mac. Approve or deny them in Sideboard, or try again in 10 minutes.', 429);
  }
  if (total >= limits.maxPendingTotal) {
    return new OAuthError('temporarily_unavailable', 'Too many sign-in requests are waiting on the Mac. Approve or deny them in Sideboard, or try again in 10 minutes.', 429);
  }
  return null;
}
