import type { DatabaseSync } from 'node:sqlite';
import type { LogEntry } from '../cloud/revocation-log.js';

/**
 * Relay evidence survives forgetting (docs/system/self-hosted-cloud.md §5.1,
 * §19.1 R7). When the relay forgets a cloud host, it keeps the host's
 * revocation log and ledger copies here for 30 days, with the account and the
 * keys that may read them back through `cloud_evidence`. The device row, its
 * enrollment and its account slot are freed at once. The relay never
 * interprets these copies; the CLI verifies them.
 */

export const CLOUD_TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** Tombstones kept per account (the newest). One stack per account, so a recovery needs only the last. */
export const MAX_TOMBSTONES_PER_ACCOUNT = 3;

export type CloudTombstone = {
  deviceId: string;
  accountId: string;
  /** The forgotten host's identity key. */
  hostKey: string;
  /** The committed `owner-bound` key, or null when the host was forgotten before approval. */
  ownerKey: string | null;
  /** Clients enrolled in the relay's computed log state when it forgot the host (the owner included). */
  enrolledKeys: string[];
  log: LogEntry[];
  ledger: string | null;
  forgottenAt: number;
  expiresAt: number;
};

/** What `cloud_evidence` may return for one device, and who may read it. */
export type CloudEvidenceSource = {
  status: 'live' | 'tombstoned';
  accountId: string;
  ownerKey: string | null;
  enrolledKeys: string[];
  log: LogEntry[];
  ledger: string | null;
  forgottenAt?: number;
};

type Row = {
  device_id: string;
  account_id: string;
  host_key: string;
  owner_key: string | null;
  enrolled_keys: string;
  log: string;
  ledger: string | null;
  forgotten_at: number;
  expires_at: number;
};

function parseList<T>(text: string): T[] {
  try {
    const value = JSON.parse(text) as unknown;
    return Array.isArray(value) ? (value as T[]) : [];
  } catch {
    return [];
  }
}

export class CloudTombstones {
  constructor(private readonly db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS cloud_tombstones (
        device_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        host_key TEXT NOT NULL,
        owner_key TEXT,
        enrolled_keys TEXT NOT NULL,
        log TEXT NOT NULL,
        ledger TEXT,
        forgotten_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS cloud_tombstones_account ON cloud_tombstones(account_id);
      CREATE INDEX IF NOT EXISTS cloud_tombstones_expires ON cloud_tombstones(expires_at);
    `);
  }

  /** Write one tombstone. The caller holds the transaction that deletes the device. */
  put(t: CloudTombstone): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO cloud_tombstones (device_id, account_id, host_key, owner_key, enrolled_keys, log, ledger, forgotten_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(t.deviceId, t.accountId, t.hostKey, t.ownerKey, JSON.stringify(t.enrolledKeys), JSON.stringify(t.log), t.ledger, t.forgottenAt, t.expiresAt);
    // Enroll, fill, forget, repeat cannot grow the relay's disk: an account keeps only its newest few.
    this.db
      .prepare(
        'DELETE FROM cloud_tombstones WHERE account_id = ? AND device_id NOT IN (SELECT device_id FROM cloud_tombstones WHERE account_id = ? ORDER BY forgotten_at DESC, rowid DESC LIMIT ?)',
      )
      .run(t.accountId, t.accountId, MAX_TOMBSTONES_PER_ACCOUNT);
  }

  /** Delete tombstones past `expiresAt`. Returns how many went. */
  purge(now = Date.now()): number {
    return Number(this.db.prepare('DELETE FROM cloud_tombstones WHERE expires_at <= ?').run(now).changes);
  }

  /** The tombstone for a forgotten device, unless it has expired (expired ones are purged first). */
  get(deviceId: string, now = Date.now()): CloudTombstone | null {
    this.purge(now);
    const row = this.db.prepare('SELECT * FROM cloud_tombstones WHERE device_id = ?').get(deviceId.trim()) as Row | undefined;
    if (!row) return null;
    return {
      deviceId: row.device_id,
      accountId: row.account_id,
      hostKey: row.host_key,
      ownerKey: row.owner_key,
      enrolledKeys: parseList<string>(row.enrolled_keys),
      log: parseList<LogEntry>(row.log),
      ledger: row.ledger,
      forgottenAt: row.forgotten_at,
      expiresAt: row.expires_at,
    };
  }
}
