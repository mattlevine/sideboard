/**
 * Which tool-call groups ("Ran 3 commands ›") a person expanded, per message,
 * for the desktop session — so leaving a chat and coming back keeps them open.
 * Keyed by chat id + message timestamp (stable across transcript reloads).
 */
const openByMessage = new Map<string, ReadonlySet<number>>();

export function turnPhaseKey(threadId: string | undefined, ts: string | undefined): string | null {
  return threadId && ts ? `${threadId}\u0000${ts}` : null;
}

export function recallOpenPhases(key: string | null): Set<number> {
  const hit = key ? openByMessage.get(key) : undefined;
  return new Set(hit ?? []);
}

export function rememberOpenPhases(key: string | null, open: ReadonlySet<number>): void {
  if (!key) return;
  if (open.size === 0) openByMessage.delete(key);
  else openByMessage.set(key, new Set(open));
}
