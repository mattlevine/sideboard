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
