import { EDGE_CREDENTIAL_TTL_MS } from '../edge/protocol.js';

/**
 * The last edge credential the relay issued to each cloud host, and when it
 * expires (S3b, §17.5). Lock reports it as how long the assistant address can
 * stay reachable: after a Lock the relay issues no more, so a frozen host's
 * tunnel lasts at most until then.
 *
 * In memory only. Until one credential lifetime has passed since this relay
 * started, a host with no record may still hold a credential issued before the
 * restart, so the answer is `unknown` (Lock says "up to 10 minutes"), not null.
 */
export class EdgeExpiry {
  private readonly until = new Map<string, number>();

  constructor(
    private readonly startedAt = Date.now(),
    private readonly lifetimeMs = EDGE_CREDENTIAL_TTL_MS,
  ) {}

  note(deviceId: string, expiresAt: number): void {
    this.until.set(deviceId, Math.max(expiresAt, this.until.get(deviceId) ?? 0));
  }

  /** When the last credential runs out; null when none is live; `unknown` when one issued before a recent restart may be. */
  reachableUntil(deviceId: string, now = Date.now()): number | null | 'unknown' {
    const t = this.until.get(deviceId);
    if (t !== undefined) return t > now ? t : null;
    return now < this.startedAt + this.lifetimeMs ? 'unknown' : null;
  }
}
