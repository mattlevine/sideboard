import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { SpritesHttp } from './sprites-http.js';
import { UsageReader, usageWindows, type UsageWindow } from './usage-windows.js';

const DAY = 86_400_000;
const at = (iso: string) => Date.parse(iso);
const row = (sprite: string, cpuSec: number, lastRecordedAt: number | null) => ({ sprite, cpuSec, memoryByteSec: 1, hotStorageByteSec: 2, writeRequests: 3, lastRecordedAt });

describe('usage is read a day at a time (§21.9)', () => {
  it('covers the month from its start to now with no gap and no overlap, the last window open', () => {
    const windows = usageWindows(at('2026-12-01T00:00:00Z'), at('2026-12-27T22:00:00Z'));
    expect(windows).toHaveLength(27);
    expect(windows[0]).toEqual({ start: at('2026-12-01T00:00:00Z'), end: at('2026-12-02T00:00:00Z') });
    expect(windows.at(-1)).toEqual({ start: at('2026-12-27T00:00:00Z'), end: null });
    for (let i = 1; i < windows.length; i += 1) expect(windows[i]!.start).toBe(windows[i - 1]!.end);
    // Older than any month: one window, then days.
    expect(usageWindows(0, at('2026-12-27T22:00:00Z'))).toHaveLength(33);
    expect(usageWindows(at('2026-12-27T00:00:00Z'), at('2026-12-27T00:00:00Z'))).toEqual([{ start: at('2026-12-27T00:00:00Z'), end: null }]);
  });

  it('adds a Sprite’s days, keeps its newest record time, and asks again only for the days that can still change', async () => {
    let now = at('2026-12-04T12:00:00Z');
    const asked: UsageWindow[] = [];
    const reader = new UsageReader(async (w) => (asked.push(w), [row('a', 1, w.start + 1000)]), () => now);
    const start = at('2026-12-01T00:00:00Z');
    expect(await reader.read(start)).toEqual([{ sprite: 'a', cpuSec: 4, memoryByteSec: 4, hotStorageByteSec: 8, writeRequests: 12, lastRecordedAt: at('2026-12-04T00:00:00Z') + 1000 }]);
    expect(asked).toHaveLength(4);
    asked.length = 0;
    now += 60_000;
    expect((await reader.read(start))[0]!.cpuSec).toBe(4);
    // The 1st and 2nd ended over a day ago. The 3rd, and today, are read again.
    expect(asked.map((w) => w.start)).toEqual([start + 2 * DAY, start + 3 * DAY]);
  });

  it('reads a month from a platform that answers 502 to a long query', async () => {
    const queries: URLSearchParams[] = [];
    const server = createServer((req, res) => {
      const q = new URL(req.url!, 'http://x').searchParams;
      queries.push(q);
      const long = (Date.parse(q.get('end') ?? new Date().toISOString()) - Date.parse(q.get('start')!)) / DAY > 2;
      res.writeHead(long ? 502 : 200, { 'content-type': 'application/json' });
      res.end(long ? '{"error":"internal_error"}' : JSON.stringify({ usage: [{ sprite_ref: 'default/s-ws', cpu_time_sec: 1, last_recorded_at: q.get('start') }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const api = new SpritesHttp('t', `http://127.0.0.1:${(server.address() as AddressInfo).port}`);
      const rows = await api.usage(new Date(Date.now() - 26 * DAY).toISOString());
      expect(rows).toHaveLength(1);
      expect(rows[0]!.sprite).toBe('s-ws');
      expect(rows[0]!.cpuSec).toBe(queries.length);
      expect(queries.length).toBeGreaterThanOrEqual(26);
      expect(queries.every((q) => q.get('group_by') === 'sprite')).toBe(true);
    } finally {
      server.close();
    }
  });
});
