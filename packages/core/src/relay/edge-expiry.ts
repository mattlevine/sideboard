/**
 * The last edge credential the relay issued to each cloud host, and when it
 * expires (S3b, §17.5). Lock reports it as how long the assistant address can
 * stay reachable: after a Lock the relay issues no more, so a frozen host's
 * tunnel lasts at most until then. In memory: after a relay restart it is
 * unknown, and Lock says "up to 10 minutes".
 */
export class EdgeExpiry {
  private readonly until = new Map<string, number>();

  note(deviceId: string, expiresAt: number): void {
    this.until.set(deviceId, Math.max(expiresAt, this.until.get(deviceId) ?? 0));
  }

  /** When the last credential runs out, or null when none was issued (or it already expired). */
  reachableUntil(deviceId: string, now = Date.now()): number | null {
    const t = this.until.get(deviceId);
    return t !== undefined && t > now ? t : null;
  }
}
