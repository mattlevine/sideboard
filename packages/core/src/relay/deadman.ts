/**
 * The relay's watch on a cloud host that stops checking in
 * (docs/system/cloud-automations-alerts.md). A serving host with automations
 * says "expect me again within N"; past that the relay pushes the owner's
 * phones, then daily, needing no host at all.
 *
 * Deadlines are in the relay database, so a redeploy loses none. After a start,
 * an overdue one waits one grace period for its host to check in.
 */
import type { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { toB64url } from '../cloud/encoding.js';
import type { CloudPushResult } from './cloud-protocol.js';

export const DEADMAN_GRACE_MS = 5 * 60_000;
export const DEADMAN_SWEEP_MS = 30_000;
const REPEAT_MS = 24 * 3_600_000;
const RETRY_MS = 10 * 60_000;
const MIN_WITHIN_MS = 1000;
const MAX_WITHIN_MS = 31 * 24 * 3_600_000;
/** A host that is gone for good stops alerting after this many days. */
const MAX_PUSHES = 14;

type Row = { device_id: string; due_at: number; next_at: number; pushes: number };

export class DeadMan {
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly sending = new Set<string>();

  constructor(
    private readonly db: DatabaseSync,
    private readonly opts: {
      push: (deviceId: string, id: string) => Promise<CloudPushResult>;
      now: () => number;
      sweepMs?: number;
      graceMs?: number;
      onLog?: (line: string) => void;
      /** The last push a silent host gets has gone: the relay stops alerting for it. */
      onEnded?: (deviceId: string) => void;
    },
  ) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cloud_deadlines (
        device_id TEXT PRIMARY KEY,
        due_at INTEGER NOT NULL,
        next_at INTEGER NOT NULL,
        pushes INTEGER NOT NULL DEFAULT 0
      );
    `);
    const soonest = opts.now() + (opts.graceMs ?? DEADMAN_GRACE_MS);
    db.prepare('UPDATE cloud_deadlines SET next_at = ? WHERE next_at < ?').run(soonest, soonest);
    this.timer = setInterval(() => void this.sweep().catch((err) => this.log(err)), opts.sweepMs ?? DEADMAN_SWEEP_MS);
    this.timer.unref?.();
  }

  close(): void {
    clearInterval(this.timer);
  }

  private log(err: unknown): void {
    this.opts.onLog?.(`deadline: ${err instanceof Error ? err.message : String(err)}`);
  }

  /**
   * The host's next check-in, `within` from now; null: nothing to watch. Says
   * whether null ended a watch, and whether that check-in was already overdue.
   */
  set(deviceId: string, within: number | null): 'cleared' | 'overdue' | null {
    if (within === null) {
      const row = this.db.prepare('SELECT due_at FROM cloud_deadlines WHERE device_id = ?').get(deviceId) as { due_at: number } | undefined;
      if (!row) return null;
      this.forget(deviceId);
      return row.due_at <= this.opts.now() ? 'overdue' : 'cleared';
    }
    const due = this.opts.now() + Math.min(MAX_WITHIN_MS, Math.max(MIN_WITHIN_MS, within));
    this.db
      .prepare(
        'INSERT INTO cloud_deadlines (device_id, due_at, next_at, pushes) VALUES (?, ?, ?, 0) ON CONFLICT(device_id) DO UPDATE SET due_at = excluded.due_at, next_at = excluded.next_at, pushes = 0',
      )
      .run(deviceId, due, due);
    return null;
  }

  forget(deviceId: string): void {
    this.db.prepare('DELETE FROM cloud_deadlines WHERE device_id = ?').run(deviceId);
  }

  async sweep(): Promise<void> {
    const now = this.opts.now();
    const rows = this.db.prepare('SELECT * FROM cloud_deadlines WHERE next_at <= ? AND pushes < ?').all(now, MAX_PUSHES) as Row[];
    await Promise.all(rows.map((row) => this.miss(row)));
  }

  private async miss(row: Row): Promise<void> {
    if (this.sending.has(row.device_id)) return;
    this.sending.add(row.device_id);
    try {
      const result = await this.opts.push(row.device_id, toB64url(randomBytes(16)));
      const now = this.opts.now();
      const gone = result === 'sent' || result === 'nobody' || result === 'duplicate';
      // Only if the host has not checked in meanwhile.
      const { changes } = this.db
        .prepare('UPDATE cloud_deadlines SET next_at = ?, pushes = pushes + ? WHERE device_id = ? AND due_at = ?')
        .run(now + (gone ? REPEAT_MS : RETRY_MS), result === 'sent' ? 1 : 0, row.device_id, row.due_at);
      if (Number(changes) && result === 'sent' && row.pushes + 1 >= MAX_PUSHES) this.opts.onEnded?.(row.device_id);
    } finally {
      this.sending.delete(row.device_id);
    }
  }
}
