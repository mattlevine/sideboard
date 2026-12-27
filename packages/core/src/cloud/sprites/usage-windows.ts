import type { UsageRow } from './sprites-api.js';

/**
 * `/v1/usage` read a day at a time (docs/system/self-hosted-cloud.md §21.9).
 * A query over a few weeks answers 502: on 2026-12-27 month to date failed
 * every time, while one day answered in 0.3 s. A host that cannot read its
 * spend renews no lease, so no workspace runs. Days add up to the whole.
 */

const DAY = 86_400_000;
/** A day that ended this long ago is kept: the platform records usage within minutes. */
const SETTLED_AFTER_MS = DAY;
/** Older than the longest month is read as one window. */
const MAX_DAYS = 32;
const AT_ONCE = 4;

/** `end` null: open, up to now. */
export type UsageWindow = { start: number; end: number | null };

/** From `startMs` to now, cut at UTC midnights. */
export function usageWindows(startMs: number, now: number): UsageWindow[] {
  const midnight = (t: number) => Math.floor(t / DAY) * DAY;
  const out: UsageWindow[] = [];
  let from = startMs;
  const oldest = midnight(now) - (MAX_DAYS - 1) * DAY;
  if (from < oldest) {
    out.push({ start: from, end: oldest });
    from = oldest;
  }
  for (let next = midnight(from) + DAY; next < now; next += DAY) {
    out.push({ start: from, end: next });
    from = next;
  }
  out.push({ start: from, end: null });
  return out;
}

/** One row per Sprite: quantities added, the newest record time. */
export function mergeUsage(rows: UsageRow[]): UsageRow[] {
  const by = new Map<string, UsageRow>();
  for (const r of rows) {
    const held = by.get(r.sprite);
    if (!held) {
      by.set(r.sprite, { ...r });
      continue;
    }
    held.cpuSec += r.cpuSec;
    held.memoryByteSec += r.memoryByteSec;
    held.hotStorageByteSec += r.hotStorageByteSec;
    held.writeRequests += r.writeRequests;
    if (r.lastRecordedAt !== null) held.lastRecordedAt = Math.max(held.lastRecordedAt ?? 0, r.lastRecordedAt);
  }
  return [...by.values()];
}

/** Reads windows, a few at once, and keeps the settled days. Any window that fails fails the reading. */
export class UsageReader {
  private readonly settled = new Map<string, UsageRow[]>();

  constructor(
    private readonly window: (w: UsageWindow) => Promise<UsageRow[]>,
    private readonly now: () => number = Date.now,
  ) {}

  async read(startMs: number): Promise<UsageRow[]> {
    const now = this.now();
    const windows = usageWindows(startMs, now);
    const rows: UsageRow[][] = [];
    for (let at = 0; at < windows.length; at += AT_ONCE) {
      rows.push(...(await Promise.all(windows.slice(at, at + AT_ONCE).map((w) => this.one(w, now)))));
    }
    return mergeUsage(rows.flat());
  }

  private async one(w: UsageWindow, now: number): Promise<UsageRow[]> {
    const key = `${w.start}-${w.end}`;
    const kept = this.settled.get(key);
    if (kept) return kept;
    const rows = await this.window(w);
    if (w.end !== null && w.end <= now - SETTLED_AFTER_MS) this.settled.set(key, rows);
    return rows;
  }
}
