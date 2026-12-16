import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isPublicKey } from '../cloud/keys.js';
import {
  computeLogState,
  MAX_LOG_ENTRIES,
  parseLogEntry,
  type LogEntry,
} from '../cloud/revocation-log.js';
import { appliedIds, ledgerHead } from './cloud-ledger.js';
import { CLOUD_TOMBSTONE_TTL_MS, CloudTombstones, type CloudEvidenceSource } from './cloud-tombstones.js';

/**
 * Cloud devices on the relay (docs/system/self-hosted-cloud.md §5.1, §2.7).
 *
 * A cloud host is its own device kind, kept apart from the `devices` table, so
 * it never counts toward the 3-Mac cap. One live cloud host per account.
 * It signs in with a one-time enrollment token that the signed-in Mac asked
 * for, then with its own host secret. The relay also keeps copies of that
 * host's revocation log (merged by set union, never replaced) and host ledger
 * (kept only when not shorter), and decides the owner-binding commit point:
 * the first `owner-bound` entry stored for a cloud device wins. It stores only
 * entries that count in the state it computes from its own copy, so the log
 * cannot be filled with entries from keys nobody enrolled.
 */

export { appliedIds, ledgerHead, MAX_LEDGER_BYTES } from './cloud-ledger.js';

export const CLOUD_ENROLL_TTL_MS = 10 * 60 * 1000;
export const CLOUD_DEVICE_PREFIX = 'cloud-';
/** Lock, removal and owner-bound entries never compete with revocations for space. */
export const RESERVED_LOG_ENTRIES = 1000;
/** A device other than the owner may hold at most this many counting general entries (a stolen phone cannot fill the pool). */
export const MAX_DEVICE_LOG_ENTRIES = 1000;

const LABEL_MAX = 60;

export type CloudDeviceRow = {
  deviceId: string;
  accountId: string;
  deviceLabel: string;
  identityKey: string;
  /** Public half of the owner secret's bootstrap key, from the deploying Mac. */
  bootstrapKey: string;
  createdAt: number;
};

export type CloudLogAppendResult = {
  accepted: string[];
  refused: { id: string; reason: string }[];
  /** True when this append stored the device's first `owner-bound`: the commit point. */
  committed: boolean;
  /** Entries stored by this append (checked, parsed), for the host to merge at once. */
  added: LogEntry[];
};

function thisModuleFile(): string {
  // eslint-disable-next-line camelcase
  const cjsFile = typeof __filename !== 'undefined' ? __filename : '';
  return cjsFile || process.argv[1] || join(process.cwd(), 'package.json');
}

function openDatabase(filePath: string): DatabaseSync {
  const req = createRequire(thisModuleFile());
  const specifier = 'node:sqlite';
  const { DatabaseSync: SqliteDatabase } = req(specifier) as typeof import('node:sqlite');
  const db = new SqliteDatabase(filePath);
  db.exec('PRAGMA journal_mode = WAL');
  return db;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function newDeviceId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  return `${CLOUD_DEVICE_PREFIX}${[...randomBytes(16)].map((b) => alphabet[b % 32]).join('')}`;
}

export function cleanCloudLabel(raw: unknown): string {
  const text = typeof raw === 'string' ? raw.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
  return text.slice(0, LABEL_MAX) || 'Cloud';
}

export class RelayCloudStore {
  private readonly db: DatabaseSync;

  private readonly maxEntries: number;
  private readonly maxPerDevice: number;

  /** Forgotten hosts' evidence, kept 30 days (§19.1 R7). */
  readonly tombstones: CloudTombstones;

  constructor(filePath: string, opts: { maxEntries?: number; maxPerDevice?: number } = {}) {
    this.maxEntries = opts.maxEntries ?? MAX_LOG_ENTRIES;
    this.maxPerDevice = opts.maxPerDevice ?? MAX_DEVICE_LOG_ENTRIES;
    mkdirSync(dirname(filePath), { recursive: true });
    this.db = openDatabase(filePath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cloud_enrollments (
        token_hash TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        label TEXT NOT NULL,
        bootstrap_key TEXT NOT NULL DEFAULT '',
        expires_at INTEGER NOT NULL,
        used_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS cloud_devices (
        device_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        host_secret_hash TEXT NOT NULL,
        device_label TEXT NOT NULL,
        identity_key TEXT NOT NULL,
        bootstrap_key TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS cloud_devices_account ON cloud_devices(account_id);
      CREATE TABLE IF NOT EXISTS cloud_log (
        device_id TEXT NOT NULL,
        entry_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        body TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (device_id, entry_id)
      );
      CREATE TABLE IF NOT EXISTS mcp_hosts (device_id TEXT PRIMARY KEY, label TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS cloud_ledger (
        device_id TEXT PRIMARY KEY,
        seq INTEGER NOT NULL,
        head TEXT NOT NULL,
        blob TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
    for (const table of ['cloud_enrollments', 'cloud_devices']) {
      const cols = this.db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
      if (!cols.some((c) => c.name === 'bootstrap_key')) this.db.exec(`ALTER TABLE ${table} ADD COLUMN bootstrap_key TEXT NOT NULL DEFAULT ''`);
    }
    this.tombstones = new CloudTombstones(this.db);
  }

  close(): void {
    this.db.close();
  }

  /** Account that owns a Mac credential, or a phone paired with one of its Macs. */
  accountFor(input: { accountToken?: string; sessionTokens?: string[] }): string | null {
    const token = input.accountToken?.trim();
    if (token) {
      const row = this.db.prepare('SELECT account_id FROM credentials WHERE token_hash = ?').get(sha256(token)) as
        | { account_id: string }
        | undefined;
      if (row) return row.account_id;
    }
    for (const sessionToken of input.sessionTokens ?? []) {
      const trimmed = sessionToken.trim();
      if (!trimmed) continue;
      const row = this.db
        .prepare('SELECT account_id FROM devices WHERE session_token_hash = ?')
        .get(sha256(trimmed)) as { account_id: string } | undefined;
      if (row) return row.account_id;
    }
    return null;
  }

  /**
   * `device_enroll`: a one-time token, single use, 10 minutes. The Mac puts it
   * in the cloud host's Fly secrets; the host spends it on first `host_register`.
   */
  enroll(
    accountToken: string,
    label: unknown,
    bootstrapKey: unknown,
    now = Date.now(),
  ): { ok: true; deviceId: string; enrollToken: string; expiresAt: number } | { ok: false; message: string } {
    const accountId = this.accountFor({ accountToken });
    if (!accountId) return { ok: false, message: 'sign in required' };
    // The anchor for owner-bound (§2.7): the public half of the owner secret `deploy` made on this Mac.
    if (!isPublicKey(bootstrapKey)) return { ok: false, message: 'enrollment needs the owner secret’s bootstrap key' };
    if (this.devicesFor(accountId).length > 0) {
      return { ok: false, message: 'This account already has a cloud host. Destroy it before deploying another.' };
    }
    const deviceId = newDeviceId();
    const enrollToken = randomBytes(32).toString('base64url');
    const expiresAt = now + CLOUD_ENROLL_TTL_MS;
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM cloud_enrollments WHERE account_id = ? AND used_at IS NULL').run(accountId);
      this.db
        .prepare('INSERT INTO cloud_enrollments (token_hash, account_id, device_id, label, bootstrap_key, expires_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(sha256(enrollToken), accountId, deviceId, cleanCloudLabel(label), bootstrapKey, expiresAt);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return { ok: true, deviceId, enrollToken, expiresAt };
  }

  /**
   * A cloud host's `host_register`. First boot spends the enrollment token;
   * later boots present the host secret alone. The identity key is recorded at
   * enrollment and may change only while nobody has bound an owner to it.
   */
  register(
    input: { deviceId: string; hostSecret: string; identityKey: string; enrollToken?: string },
    now = Date.now(),
  ): { ok: true; accountId: string; deviceLabel: string } | { ok: false; message: string } {
    const deviceId = input.deviceId.trim();
    const hostSecret = input.hostSecret.trim();
    if (!deviceId.startsWith(CLOUD_DEVICE_PREFIX) || hostSecret.length < 32 || !isPublicKey(input.identityKey)) {
      return { ok: false, message: 'cloud host registration is incomplete' };
    }
    const existing = this.device(deviceId);
    const row = this.db.prepare('SELECT host_secret_hash FROM cloud_devices WHERE device_id = ?').get(deviceId) as
      | { host_secret_hash: string }
      | undefined;
    if (existing && row) {
      if (!sameHash(row.host_secret_hash, sha256(hostSecret))) return { ok: false, message: 'host secret rejected' };
      if (existing.identityKey !== input.identityKey) {
        if (this.ownerBound(deviceId)) return { ok: false, message: 'This cloud host is bound to another identity key.' };
        this.db.prepare('UPDATE cloud_devices SET identity_key = ? WHERE device_id = ?').run(input.identityKey, deviceId);
      }
      return { ok: true, accountId: existing.accountId, deviceLabel: existing.deviceLabel };
    }
    const token = input.enrollToken?.trim();
    if (!token) return { ok: false, message: 'This cloud host is not enrolled. Run sideboard cloud deploy.' };
    this.db.exec('BEGIN');
    try {
      const enrollment = this.db
        .prepare('SELECT account_id, device_id, label, bootstrap_key, expires_at, used_at FROM cloud_enrollments WHERE token_hash = ?')
        .get(sha256(token)) as
        | { account_id: string; device_id: string; label: string; bootstrap_key: string; expires_at: number; used_at: number | null }
        | undefined;
      if (!enrollment || enrollment.used_at !== null || enrollment.expires_at < now || enrollment.device_id !== deviceId) {
        this.db.exec('ROLLBACK');
        return { ok: false, message: 'enrollment token rejected' };
      }
      if (this.devicesFor(enrollment.account_id).length > 0) {
        this.db.exec('ROLLBACK');
        return { ok: false, message: 'This account already has a cloud host.' };
      }
      this.db.prepare('UPDATE cloud_enrollments SET used_at = ? WHERE token_hash = ?').run(now, sha256(token));
      this.db
        .prepare(
          'INSERT INTO cloud_devices (device_id, account_id, host_secret_hash, device_label, identity_key, bootstrap_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(deviceId, enrollment.account_id, sha256(hostSecret), enrollment.label, input.identityKey, enrollment.bootstrap_key, now);
      this.db.exec('COMMIT');
      return { ok: true, accountId: enrollment.account_id, deviceLabel: enrollment.label };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * A cloud host asking for its assistant address (S3b, §17.1): its device id
   * and host secret, as at `host_register`. Verify only; never enrolls. The
   * relay vouches for a registered cloud device whatever its hold state.
   */
  verifyHost(input: { deviceId: string; hostSecret: string }): { ok: true; accountId: string } | { ok: false; message: string } {
    const deviceId = input.deviceId.trim();
    if (!deviceId.startsWith(CLOUD_DEVICE_PREFIX)) return { ok: false, message: 'not a cloud host' };
    const row = this.db.prepare('SELECT account_id, host_secret_hash FROM cloud_devices WHERE device_id = ?').get(deviceId) as
      | { account_id: string; host_secret_hash: string }
      | undefined;
    if (!row || !sameHash(row.host_secret_hash, sha256(input.hostSecret.trim()))) return { ok: false, message: 'cloud host not recognized' };
    return { ok: true, accountId: row.account_id };
  }

  device(deviceId: string): CloudDeviceRow | null {
    const row = this.db
      .prepare('SELECT device_id, account_id, device_label, identity_key, bootstrap_key, created_at FROM cloud_devices WHERE device_id = ?')
      .get(deviceId.trim()) as
      | { device_id: string; account_id: string; device_label: string; identity_key: string; bootstrap_key: string; created_at: number }
      | undefined;
    return row
      ? {
          deviceId: row.device_id,
          accountId: row.account_id,
          deviceLabel: row.device_label,
          identityKey: row.identity_key,
          bootstrapKey: row.bootstrap_key,
          createdAt: row.created_at,
        }
      : null;
  }

  devicesFor(accountId: string): CloudDeviceRow[] {
    const rows = this.db
      .prepare('SELECT device_id FROM cloud_devices WHERE account_id = ? ORDER BY created_at, device_id')
      .all(accountId) as { device_id: string }[];
    return rows.map((row) => this.device(row.device_id)).filter((row): row is CloudDeviceRow => row !== null);
  }

  readLog(deviceId: string): LogEntry[] {
    const rows = this.db
      .prepare('SELECT body FROM cloud_log WHERE device_id = ? ORDER BY entry_id')
      .all(deviceId.trim()) as { body: string }[];
    const out: LogEntry[] = [];
    for (const row of rows) {
      try {
        const entry = parseLogEntry(JSON.parse(row.body), { skipCrypto: true });
        if (entry) out.push(entry);
      } catch {
        // A row this process wrote always parses; skip anything else.
      }
    }
    return out;
  }

  /** The stored `owner-bound` entry, if the commit point has passed. */
  ownerBound(deviceId: string): LogEntry | null {
    const row = this.db
      .prepare("SELECT body FROM cloud_log WHERE device_id = ? AND kind = 'owner-bound' ORDER BY created_at, entry_id LIMIT 1")
      .get(deviceId.trim()) as { body: string } | undefined;
    return row ? parseLogEntry(JSON.parse(row.body), { skipCrypto: true }) : null;
  }

  /**
   * `deploy --re-pair` (§2.3): move the bootstrap anchor to the new owner
   * secret, only while no owner is bound. Account-authorized (the Mac).
   */
  setBootstrapKey(accountToken: string, deviceId: string, bootstrapKey: unknown): { ok: true } | { ok: false; message: string } {
    const accountId = this.accountFor({ accountToken });
    if (!accountId) return { ok: false, message: 'sign in required' };
    if (!isPublicKey(bootstrapKey)) return { ok: false, message: 'not a bootstrap key' };
    const device = this.device(deviceId);
    const pending = this.db.prepare('SELECT 1 FROM cloud_enrollments WHERE device_id = ? AND account_id = ?').get(deviceId, accountId);
    if ((device && device.accountId !== accountId) || (!device && !pending)) return { ok: false, message: 'cloud host not found' };
    if (device && this.ownerBound(device.deviceId)) return { ok: false, message: 'This cloud host is already approved; re-pair works only before approval.' };
    this.db.prepare('UPDATE cloud_devices SET bootstrap_key = ? WHERE device_id = ?').run(bootstrapKey, deviceId);
    this.db.prepare('UPDATE cloud_enrollments SET bootstrap_key = ? WHERE device_id = ?').run(bootstrapKey, deviceId);
    return { ok: true };
  }

  /** The state the relay computes from its copies: its anchor, and the host's `applied` records. */
  private state(device: CloudDeviceRow, extra: LogEntry[] = []) {
    return computeLogState([...this.readLog(device.deviceId), ...extra], {
      host: device.identityKey,
      bootstrapKeys: new Set(device.bootstrapKey ? [device.bootstrapKey] : []),
      applied: appliedIds(this.readLedger(device.deviceId)),
    });
  }

  /**
   * Set union, in one pass over the stored log plus the batch. Each entry is
   * checked (shape, id, signature, this host's key) and stored only if it
   * counts: from the owner (anchored to the enrolled bootstrap key) or an
   * enrolled, not-removed client. The first `owner-bound` is the commit point.
   * Lock, removal and owner-bound have their own reserve, so a full log never
   * blocks Lock my cloud or removing a lost phone.
   */
  appendLog(deviceId: string, raws: unknown[], now = Date.now()): CloudLogAppendResult | null {
    const device = this.device(deviceId);
    if (!device) return null;
    const accepted: string[] = [];
    const refused: { id: string; reason: string }[] = [];
    const added: LogEntry[] = [];
    const stored = new Set(this.readLog(device.deviceId).map((e) => e.id));
    const fresh: LogEntry[] = [];
    for (const raw of raws) {
      const id = raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string' ? (raw as { id: string }).id : '';
      const entry = parseLogEntry(raw);
      if (!entry) refused.push({ id, reason: 'invalid entry' });
      else if (entry.host !== device.identityKey) refused.push({ id: entry.id, reason: 'entry is for another cloud host' });
      else if (stored.has(entry.id)) accepted.push(entry.id);
      else if (!fresh.some((e) => e.id === entry.id)) fresh.push(entry);
    }
    const first = this.ownerBound(device.deviceId);
    // A later owner-bound from anyone else is refused outright, so it cannot turn the batch into an owner conflict.
    for (const entry of fresh.filter((e) => e.kind === 'owner-bound' && first && first.device !== e.device)) {
      refused.push({ id: entry.id, reason: 'claimed by another device' });
    }
    const candidates = fresh.filter((e) => !(e.kind === 'owner-bound' && first && first.device !== e.device));
    const state = this.state(device, candidates);
    let committed = false;
    // Caps count only stored entries that still count after this merge, so a removed (stolen) phone's
    // entries cannot keep later revocations out; a non-owner device also has its own share (§5.1 item 5).
    const isReserved = (e: LogEntry) => e.kind === 'lock' || e.kind === 'remove-client' || e.kind === 'owner-bound';
    let reserve = 0;
    let general = 0;
    const perDevice = new Map<string, number>();
    for (const e of this.readLog(device.deviceId)) {
      if (!state.valid.has(e.id)) continue;
      if (isReserved(e)) reserve += 1;
      else {
        general += 1;
        perDevice.set(e.device, (perDevice.get(e.device) ?? 0) + 1);
      }
    }
    for (const entry of candidates) {
      if (!state.valid.has(entry.id)) {
        refused.push({ id: entry.id, reason: state.rejected.find((r) => r.id === entry.id)?.reason ?? 'not enrolled' });
        continue;
      }
      const reserved = isReserved(entry);
      if (reserved ? reserve >= RESERVED_LOG_ENTRIES : general >= this.maxEntries) {
        refused.push({ id: entry.id, reason: 'log is full' });
        continue;
      }
      const share = perDevice.get(entry.device) ?? 0;
      if (!reserved && entry.device !== state.owner && share >= this.maxPerDevice) {
        refused.push({ id: entry.id, reason: 'this device’s share of the log is full' });
        continue;
      }
      if (reserved) reserve += 1;
      else {
        general += 1;
        perDevice.set(entry.device, share + 1);
      }
      if (entry.kind === 'owner-bound' && !first) committed = true;
      this.db
        .prepare('INSERT INTO cloud_log (device_id, entry_id, kind, body, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(device.deviceId, entry.id, entry.kind, JSON.stringify(entry), now);
      accepted.push(entry.id);
      added.push(entry);
    }
    return { accepted, refused, committed, added };
  }

  /**
   * True when `lockId` is a valid `lock` from an enrolled client in the stored
   * log, or one the host applied. Lock my cloud uses this to have the relay
   * forget the cloud host, with or without the host's cooperation.
   */
  lockIsValid(deviceId: string, lockId: string): boolean {
    const device = this.device(deviceId);
    return device ? this.state(device).lockIds.includes(lockId) : false;
  }

  readLedger(deviceId: string): string | null {
    const row = this.db.prepare('SELECT blob FROM cloud_ledger WHERE device_id = ?').get(deviceId.trim()) as
      | { blob: string }
      | undefined;
    return row?.blob ?? null;
  }

  /** Keep the host ledger copy unless it is shorter than the one stored. */
  putLedger(deviceId: string, blob: string, now = Date.now()): 'stored' | 'kept' | 'invalid' {
    const head = ledgerHead(blob);
    if (!head || !this.device(deviceId)) return 'invalid';
    const prior = this.db.prepare('SELECT seq, head FROM cloud_ledger WHERE device_id = ?').get(deviceId) as
      | { seq: number; head: string }
      | undefined;
    if (prior && (head.seq < prior.seq || (head.seq === prior.seq && head.head !== prior.head))) return 'kept';
    this.db
      .prepare(
        'INSERT INTO cloud_ledger (device_id, seq, head, blob, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(device_id) DO UPDATE SET seq = excluded.seq, head = excluded.head, blob = excluded.blob, updated_at = excluded.updated_at',
      )
      .run(deviceId, head.seq, head.head, blob, now);
    return 'stored';
  }

  /** The keys that may read a device's evidence: the committed owner, and the clients enrolled in the relay's computed state. */
  private evidenceKeys(device: CloudDeviceRow): { ownerKey: string | null; enrolledKeys: string[] } {
    return { ownerKey: this.ownerBound(device.deviceId)?.device ?? null, enrolledKeys: this.state(device).enrolled };
  }

  /** `cloud_evidence`'s source for a live device, or a forgotten one's unexpired tombstone (§19.1 R7). */
  evidence(deviceId: string, now = Date.now()): CloudEvidenceSource | null {
    const device = this.device(deviceId);
    if (device) {
      const keys = this.evidenceKeys(device);
      return { status: 'live', accountId: device.accountId, ...keys, log: this.readLog(device.deviceId), ledger: this.readLedger(device.deviceId) };
    }
    const t = this.tombstones.get(deviceId, now);
    return t ? { status: 'tombstoned', accountId: t.accountId, ownerKey: t.ownerKey, enrolledKeys: t.enrolledKeys, log: t.log, ledger: t.ledger, forgottenAt: t.forgottenAt } : null;
  }

  /**
   * Forget the cloud host: its sign-in, its enrollment and its account slot go
   * at once. In the same transaction its log and ledger copies move to a
   * 30-day tombstone, with the account and the keys that may read them (R7).
   */
  forget(deviceId: string, now = Date.now()): boolean {
    const id = deviceId.trim();
    const device = this.device(id);
    if (!device) return false;
    this.db.exec('BEGIN');
    try {
      this.tombstones.purge(now);
      this.tombstones.put({
        deviceId: id,
        accountId: device.accountId,
        hostKey: device.identityKey,
        ...this.evidenceKeys(device),
        log: this.readLog(id),
        ledger: this.readLedger(id),
        forgottenAt: now,
        expiresAt: now + CLOUD_TOMBSTONE_TTL_MS,
      });
      this.db.prepare('DELETE FROM cloud_devices WHERE device_id = ?').run(id);
      this.db.prepare('DELETE FROM cloud_enrollments WHERE device_id = ?').run(id);
      this.db.prepare('DELETE FROM cloud_log WHERE device_id = ?').run(id);
      this.db.prepare('DELETE FROM cloud_ledger WHERE device_id = ?').run(id);
      // Its assistant address goes at once (S3b): a new host gets a new random name.
      this.db.prepare('DELETE FROM mcp_hosts WHERE device_id = ?').run(id);
      this.db.exec('COMMIT');
      return true;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }
}
