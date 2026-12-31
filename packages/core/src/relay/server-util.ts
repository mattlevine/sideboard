import type { IncomingMessage } from 'node:http';

/**
 * Client address for the phone-socket cap.
 * With `SIDEBOARD_RELAY_TRUST_PROXY=1`, the last `X-Forwarded-For` hop is the
 * address the trusted proxy appended. A client-supplied `Fly-Client-IP` is
 * ignored on that path: Caddy does not overwrite it, so it cannot skip the cap.
 * On Fly, leave the flag unset. Fly overwrites `Fly-Client-IP`.
 */
export function relayClientIp(req: IncomingMessage): string {
  if (process.env.SIDEBOARD_RELAY_TRUST_PROXY === '1') {
    const forwarded = req.headers['x-forwarded-for'];
    const raw = Array.isArray(forwarded) ? forwarded.join(',') : forwarded;
    const hop = raw
      ?.split(',')
      .map((part) => part.trim())
      .filter(Boolean)
      .pop();
    if (hop) return hop;
  }
  const fly = req.headers['fly-client-ip'];
  if (typeof fly === 'string' && fly.trim()) return fly.trim();
  return req.socket.remoteAddress ?? 'unknown';
}

/** The commit the relay was built from, as `/health` reports it; nothing unless the deploy gave one. */
export function relayBuild(explicit?: string): { build?: string } {
  const build = (explicit ?? process.env.SIDEBOARD_RELAY_BUILD ?? '').trim();
  return /^[A-Za-z0-9._-]{1,64}$/.test(build) ? { build } : {};
}

/** Production OAuth redirects need the public https origin. Dev may omit it. */
export function assertRelayPublicOrigin(env: NodeJS.ProcessEnv = process.env): void {
  if (env.NODE_ENV !== 'production') return;
  if (env.SIDEBOARD_RELAY_PUBLIC_ORIGIN?.trim()) return;
  throw new Error(
    'SIDEBOARD_RELAY_PUBLIC_ORIGIN is required in production. Set it to the public https origin with no path, for example https://relay.example.com.',
  );
}

/** Protocol ping so Fly and NAT keep an idle WebSocket. */
export function startRelaySocketPing(
  ws: {
    readyState: number;
    OPEN: number;
    ping: () => void;
    on: (event: 'close' | 'error', fn: () => void) => void;
  },
  intervalMs: number,
): () => void {
  const ping = setInterval(() => {
    if (ws.readyState !== ws.OPEN) {
      clearInterval(ping);
      return;
    }
    try {
      ws.ping();
    } catch {
      clearInterval(ping);
    }
  }, intervalMs);
  const stop = () => clearInterval(ping);
  ws.on('close', stop);
  ws.on('error', stop);
  return stop;
}

/**
 * Largest message a phone, Mac or cloud host may send on `/remote`. The
 * phone's media cap (1.5 MB images, E2E and base64) fits well inside it;
 * `ws`'s own default is 100 MiB.
 */
export const REMOTE_MAX_PAYLOAD = 8 * 1024 * 1024;
/** A peer that stops reading is cut off once this much waits in its send queue. */
export const REMOTE_MAX_BUFFERED = 32 * 1024 * 1024;

/** Send without letting a slow reader grow the relay's memory. */
export function boundedSend(
  ws: { readyState: number; OPEN: number; bufferedAmount: number; send: (data: string) => void; terminate: () => void },
  data: string,
): void {
  if (ws.readyState !== ws.OPEN) return;
  if (ws.bufferedAmount > REMOTE_MAX_BUFFERED) {
    ws.terminate();
    return;
  }
  ws.send(data);
}
