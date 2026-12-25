import type { WebSocketLike } from '../../packages/core/src/cloud/client/cloud-client';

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

/**
 * The relay answers for one account per request, and this phone's Macs may be
 * on two. The host counts as gone only when no pairing lists it, and at least
 * one answered.
 */
export async function goneFromEveryPairing(openSocket: (url: string) => WebSocketLike, relayUrl: string, sessionTokens: string[], deviceId: string): Promise<boolean> {
  let answered = false;
  for (const token of sessionTokens) {
    const rows = await listCloudHosts(openSocket, relayUrl, [token]);
    if (rows?.some((r) => r.deviceId === deviceId)) return false;
    answered ||= rows !== null;
  }
  return answered;
}
