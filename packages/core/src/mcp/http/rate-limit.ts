/** Token buckets keyed by string: `burst` capacity, refilled at `perMinute`. */
export class TokenBuckets {
  private readonly rows = new Map<string, { tokens: number; at: number }>();
  constructor(
    private readonly perMinute: number,
    private readonly burst = Math.max(1, Math.ceil(perMinute / 2)),
    /** Keys held at most; past it the oldest tenth go at once (memory stays bounded under a spray of keys). */
    private readonly maxKeys = 10_000,
  ) {}

  /** Seconds to wait, or 0 when this request (of `cost` tokens, at most `burst`) may pass. */
  take(key: string, now = Date.now(), cost = 1): number {
    let row = this.rows.get(key);
    if (!row) {
      if (this.rows.size >= this.maxKeys) this.prune();
      row = { tokens: this.burst, at: now };
      this.rows.set(key, row);
    }
    row.tokens = Math.min(this.burst, row.tokens + ((now - row.at) / 60_000) * this.perMinute);
    row.at = now;
    if (row.tokens < cost) return Math.ceil(((cost - row.tokens) / this.perMinute) * 60);
    row.tokens -= cost;
    return 0;
  }

  /** Oldest-inserted first, down to 90%: one pass per thousand new keys, not one per key. */
  private prune(): void {
    for (const key of this.rows.keys()) {
      if (this.rows.size < this.maxKeys * 0.9) break;
      this.rows.delete(key);
    }
  }
}

/** Unauthenticated OAuth routes that read a body, fetch metadata, hash, or write to disk. */
export const OAUTH_RATE_LIMITED_PATHS: ReadonlySet<string> = new Set(['/register', '/authorize', '/token', '/revoke']);

/**
 * Limits for {@link OAUTH_RATE_LIMITED_PATHS}, per route. A real sign-in from
 * claude.ai or ChatGPT is one `/register`, one or two `/authorize`, and one
 * `/token` within a few seconds, then a `/token` refresh about hourly per
 * connector, so both limits leave room for several sign-ins at once.
 * - per source address: burst 10, then 20 a minute
 * - per origin (all public traffic, or all loopback): burst 30, then 60 a minute
 */
export const OAUTH_RATE = {
  perSource: { burst: 10, perMinute: 20 },
  perOrigin: { burst: 30, perMinute: 60 },
} as const;

/**
 * Runs before any body is read or any credential checked. Edge tunnel streams
 * carry the client's address the edge saw (PROXY v1 on Fly, `edge/server.ts`),
 * so a flooding address is stopped on its own; when no address is known, all
 * public traffic shares its origin's bucket. Either way one flood cannot fill
 * the store. Per-route buckets keep a `/register` flood from blocking connected
 * assistants' `/token` refreshes.
 */
export class OAuthRateLimit {
  private readonly bySource: TokenBuckets;
  private readonly byOrigin: TokenBuckets;
  constructor() {
    this.bySource = new TokenBuckets(OAUTH_RATE.perSource.perMinute, OAUTH_RATE.perSource.burst);
    this.byOrigin = new TokenBuckets(OAUTH_RATE.perOrigin.perMinute, OAUTH_RATE.perOrigin.burst);
  }

  /** Seconds to wait (0 = go). `source` is the peer address; tunnel streams have none. */
  take(route: string, origin: 'public' | 'loopback', source: string | undefined, now = Date.now()): number {
    // Source first: a flooding address that has one is stopped without draining everyone's bucket.
    if (source) {
      const wait = this.bySource.take(`${route} ${origin} ${source}`, now);
      if (wait > 0) return wait;
    }
    return this.byOrigin.take(`${route} ${origin}`, now);
  }
}
