/**
 * Agent-writable bounded window beside `.sideboard/listeners/<id>/run`.
 * File name matches LISTENER_EXPIRE in discover.ts.
 */

/** Parse expire file body: first non-empty line must be an ISO-8601 instant. */
export function parseListenerExpire(raw: string | null | undefined): string | null {
  if (raw == null) return null;
  const first = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!first) return null;
  const ms = Date.parse(first);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

/** True when expiresAt is set and now is at or past that instant. */
export function isListenerExpired(
  listener: { expiresAt: string | null },
  nowMs: number = Date.now(),
): boolean {
  if (!listener.expiresAt) return false;
  const ms = Date.parse(listener.expiresAt);
  if (!Number.isFinite(ms)) return false;
  return nowMs >= ms;
}
