import type { WebSocketLike } from '../../packages/core/src/cloud/client/cloud-client';
import { sha256B64url, utf8 } from '../../packages/core/src/cloud/encoding';

/**
 * The account's cloud hosts as the relay lists them for this phone's Mac
 * pairings (docs/system/self-hosted-cloud.md §5.1). Works with every Mac off.
 */

export type PhoneCloudRow = { deviceId: string; deviceLabel: string; online: boolean; ownerBound: boolean };

const LIST_TIMEOUT_MS = 8000;

/** Null when the relay did not answer, or refused these credentials: not the same as "no hosts". */
export function listCloudHosts(openSocket: (url: string) => WebSocketLike, relayUrl: string, sessionTokens: string[]): Promise<PhoneCloudRow[] | null> {
  return new Promise((resolve) => {
    let ws: WebSocketLike;
    try {
      ws = openSocket(relayUrl);
    } catch {
      resolve(null);
      return;
    }
    let settled = false;
    const done = (rows: PhoneCloudRow[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.close();
      resolve(rows);
    };
    const timer = setTimeout(() => done(null), LIST_TIMEOUT_MS);
    ws.addEventListener('open', () => ws.send(JSON.stringify({ type: 'cloud_list', sessionTokens })));
    ws.addEventListener('message', (event) => {
      try {
        const msg = JSON.parse(String(event.data)) as { type?: string; hosts?: PhoneCloudRow[] };
        if (msg.type === 'cloud_hosts' && Array.isArray(msg.hosts)) done(msg.hosts);
        else if (msg.type === 'error') done(null);
      } catch {
        done(null);
      }
    });
    ws.addEventListener('error', () => done(null));
    ws.addEventListener('close', () => done(null));
  });
}

const pairingId = (sessionToken: string): string => sha256B64url(utf8(sessionToken));

/** Is the recorded pairing still one of this phone's? */
export function hasPairing(owner: string | null, sessionTokens: string[]): boolean {
  return owner !== null && sessionTokens.some((t) => pairingId(t) === owner);
}

/**
 * The relay answers for one account per request, and this phone's Macs may be
 * on two. Only the pairing that owns the host can say it is gone. While that
 * one is not known (or was replaced), every pairing has to answer without it:
 * a pairing that timed out might be the owner.
 */
export async function findOwnerPairing(
  openSocket: (url: string) => WebSocketLike,
  relayUrl: string,
  sessionTokens: string[],
  deviceId: string,
  owner: string | null,
): Promise<{ owner: string | null; listed: boolean; gone: boolean }> {
  const known = sessionTokens.find((t) => pairingId(t) === owner);
  let everyAnswered = true;
  for (const token of known ? [known] : sessionTokens) {
    const rows = await listCloudHosts(openSocket, relayUrl, [token]);
    if (rows?.some((r) => r.deviceId === deviceId)) return { owner: pairingId(token), listed: true, gone: false };
    everyAnswered &&= rows !== null;
  }
  return { owner, listed: false, gone: everyAnswered };
}
