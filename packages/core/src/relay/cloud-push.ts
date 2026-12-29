import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { LINE_PREFIX, verifyLine } from '../cloud/keys.js';
import { cloudPushMessage, ExpoRejected, isExpoPushToken, type CloudPushMessage } from '../remote/push.js';
import { cloudPushSigningBytes, type CloudClientMessage, type CloudPushKind, type CloudPushResult } from './cloud-protocol.js';
import { openDatabase } from './cloud-store-db.js';
import { DeadMan } from './deadman.js';
import type { RelayCloudStore } from './cloud-store.js';

/**
 * Pushes from a cloud host to its owner's phones (docs/system/self-hosted-cloud.md §5.1).
 *
 * A phone never pairs with a cloud host at the relay: it reaches one with a Mac
 * pairing's session token. So it asks here, signing with the key the host
 * enrolled, and every send checks that key is still enrolled. Removing the
 * phone, Lock and forgetting the host each stop it. The host names no token
 * and no words: only a kind and an opaque id.
 */

/** Phones one cloud host can alert. */
export const CLOUD_PUSH_PHONES = 16;
/** Per cloud host: at most `max` of a kind in any `windowMs`. */
export const CLOUD_PUSH_LIMITS: Record<CloudPushKind, readonly { max: number; windowMs: number }[]> = {
  needs_you: [
    { max: 10, windowMs: 10 * 60_000 },
    { max: 60, windowMs: 24 * 3_600_000 },
  ],
  ask: [
    { max: 10, windowMs: 10 * 60_000 },
    { max: 60, windowMs: 24 * 3_600_000 },
  ],
  alert: [
    { max: 10, windowMs: 10 * 60_000 },
    { max: 100, windowMs: 24 * 3_600_000 },
  ],
  stopped: [
    { max: 10, windowMs: 10 * 60_000 },
    { max: 60, windowMs: 24 * 3_600_000 },
  ],
  behind: [{ max: 20, windowMs: 24 * 3_600_000 }],
  version: [{ max: 30, windowMs: 24 * 3_600_000 }],
  action: [
    { max: 10, windowMs: 10 * 60_000 },
    { max: 60, windowMs: 24 * 3_600_000 },
  ],
  unanswered: [{ max: 20, windowMs: 24 * 3_600_000 }],
  // Why there is none. The host sends the cap once a day for each automation.
  unanswered_cap: [{ max: 20, windowMs: 24 * 3_600_000 }],
  unanswered_key: [{ max: 20, windowMs: 24 * 3_600_000 }],
  unanswered_declined: [{ max: 20, windowMs: 24 * 3_600_000 }],
  unanswered_time: [{ max: 20, windowMs: 24 * 3_600_000 }],
  // A host that comes and goes is not news every time.
  missed: [
    { max: 1, windowMs: 15 * 60_000 },
    { max: 6, windowMs: 24 * 3_600_000 },
  ],
  // Short: each restart of a held host should say so. Long enough that a crash loop cannot flood.
  waiting: [{ max: 1, windowMs: 15 * 60_000 }],
};
/** Sent ids are kept this long, so a host that lost an answer and asks again alerts nobody twice. */
const KEEP_MS = 30 * 24 * 3_600_000;

type Register = Extract<CloudClientMessage, { type: 'cloud_push_register' }>;

export class CloudPush {
  private readonly db: DatabaseSync;
  private readonly sending = new Map<string, Promise<CloudPushResult>>();
  private readonly deadman: DeadMan;

  constructor(
    filePath: string,
    private readonly store: RelayCloudStore,
    private readonly opts: {
      send: (messages: CloudPushMessage[]) => Promise<void>;
      now?: () => number;
      onLog?: (line: string) => void;
      /** How often missed check-ins are looked for, and the grace after a start (tests). */
      deadman?: { sweepMs?: number; graceMs?: number };
    },
  ) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.db = openDatabase(filePath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cloud_push_tokens (
        device_id TEXT NOT NULL,
        key_id TEXT NOT NULL,
        token TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, key_id)
      );
      CREATE TABLE IF NOT EXISTS cloud_push_sent (
        device_id TEXT NOT NULL,
        push_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        sent_at INTEGER NOT NULL,
        answered INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (device_id, push_id)
      );
    `);
    // Left unanswered by a relay that stopped mid-send: not known to have gone, so the host's next ask sends it.
    this.db.exec('DELETE FROM cloud_push_sent WHERE answered = 0');
    this.deadman = new DeadMan(this.db, {
      push: (deviceId, id) => this.send(deviceId, 'missed', id),
      now: () => this.now(),
      ...opts.deadman,
      ...(opts.onLog ? { onLog: opts.onLog } : {}),
    });
  }

  /** A host's next check-in (deadman.ts). */
  deadline(deviceId: string, within: number | null): void {
    this.deadman.set(deviceId, within);
  }

  /** Push for every check-in that is overdue now (the timer does this too). */
  sweepDeadlines(): Promise<void> {
    return this.deadman.sweep();
  }

  close(): void {
    this.deadman.close();
    this.db.close();
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  /** Keys enrolled on a cloud host now; none once it is locked or forgotten. */
  private enrolled(deviceId: string): Set<string> {
    if (!this.store.device(deviceId) || this.store.lockApplies(deviceId)) return new Set();
    return new Set(this.store.evidence(deviceId)?.enrolledKeys ?? []);
  }

  /** Null when done, else why not, in the words the phone gets. */
  register(msg: Register): string | null {
    const signed = verifyLine(msg.keyId, LINE_PREFIX.push, cloudPushSigningBytes(msg), msg.sig);
    // Turning off needs only the key: a phone that just dropped its last Mac pairing has no account left to show.
    if (!msg.on) {
      if (!signed) return 'phone alerts refused';
      this.db.prepare('DELETE FROM cloud_push_tokens WHERE device_id = ? AND key_id = ?').run(msg.deviceId, msg.keyId);
      return null;
    }
    const accountId = this.store.accountFor(msg);
    const device = this.store.device(msg.deviceId);
    if (!accountId || !device || device.accountId !== accountId) return 'cloud host not found';
    const enrolled = this.enrolled(device.deviceId);
    if (!signed || !isExpoPushToken(msg.token) || !enrolled.has(msg.keyId)) return 'phone alerts refused';
    // Removed phones give up their rows, so they never fill the cap.
    const held = this.db.prepare('SELECT key_id FROM cloud_push_tokens WHERE device_id = ?').all(device.deviceId) as { key_id: string }[];
    for (const row of held) if (!enrolled.has(row.key_id)) this.db.prepare('DELETE FROM cloud_push_tokens WHERE device_id = ? AND key_id = ?').run(device.deviceId, row.key_id);
    // One row per key and per token: a new token replaces the old, and a phone added again keeps one.
    this.db.prepare('DELETE FROM cloud_push_tokens WHERE device_id = ? AND (key_id = ? OR token = ?)').run(device.deviceId, msg.keyId, msg.token);
    const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM cloud_push_tokens WHERE device_id = ?').get(device.deviceId) as { n: number };
    if (n >= CLOUD_PUSH_PHONES) return 'too many phones';
    this.db.prepare('INSERT INTO cloud_push_tokens (device_id, key_id, token, updated_at) VALUES (?, ?, ?, ?)').run(device.deviceId, msg.keyId, msg.token, this.now());
    return null;
  }

  private tokens(deviceId: string): string[] {
    const enrolled = this.enrolled(deviceId);
    const rows = this.db.prepare('SELECT key_id, token FROM cloud_push_tokens WHERE device_id = ? ORDER BY updated_at').all(deviceId) as { key_id: string; token: string }[];
    return [...new Set(rows.filter((row) => enrolled.has(row.key_id)).map((row) => row.token))];
  }

  /** One push for `id` to every phone still enrolled on `deviceId`. */
  send(deviceId: string, kind: CloudPushKind, id: string): Promise<CloudPushResult> {
    const key = `${deviceId}\n${id}`;
    const running = this.sending.get(key);
    if (running) return running;
    const sent = this.deliver(deviceId, kind, id).finally(() => this.sending.delete(key));
    this.sending.set(key, sent);
    return sent;
  }

  private async deliver(deviceId: string, kind: CloudPushKind, id: string): Promise<CloudPushResult> {
    const now = this.now();
    this.db.prepare('DELETE FROM cloud_push_sent WHERE sent_at < ?').run(now - KEEP_MS);
    if (this.db.prepare('SELECT 1 FROM cloud_push_sent WHERE device_id = ? AND push_id = ?').get(deviceId, id)) return 'duplicate';
    const tokens = this.tokens(deviceId);
    if (tokens.length === 0) return 'nobody';
    for (const { max, windowMs } of CLOUD_PUSH_LIMITS[kind]) {
      const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM cloud_push_sent WHERE device_id = ? AND kind = ? AND sent_at > ?').get(deviceId, kind, now - windowMs) as { n: number };
      if (n >= max) return 'limited';
    }
    this.db.prepare('INSERT INTO cloud_push_sent (device_id, push_id, kind, sent_at) VALUES (?, ?, ?, ?)').run(deviceId, id, kind, now);
    try {
      await this.opts.send(tokens.map((to) => cloudPushMessage({ to, id, kind })));
    } catch (err) {
      this.opts.onLog?.(`push: ${err instanceof Error ? err.message : String(err)}`);
      if (!(err instanceof ExpoRejected)) {
        // Expo took nothing: the id is free again and the host asks later.
        this.db.prepare('DELETE FROM cloud_push_sent WHERE device_id = ? AND push_id = ?').run(deviceId, id);
        return 'retry';
      }
    }
    this.db.prepare('UPDATE cloud_push_sent SET answered = 1 WHERE device_id = ? AND push_id = ?').run(deviceId, id);
    return 'sent';
  }

  /** The relay forgot this cloud host. */
  forget(deviceId: string): void {
    this.db.prepare('DELETE FROM cloud_push_tokens WHERE device_id = ?').run(deviceId);
    this.db.prepare('DELETE FROM cloud_push_sent WHERE device_id = ?').run(deviceId);
    this.deadman.forget(deviceId);
  }
}
