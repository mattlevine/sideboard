import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AccountEventSink } from './account-events.js';
import { openDatabase } from './cloud-store-db.js';

/**
 * GitHub’s issuer. The subject is the numeric user id, not the login.
 * Cursor uses {@link CURSOR_ACCOUNT_ISSUER}. Entire uses the regional
 * auth host that issued the login (`https://us.auth.entire.io` and the
 * other `https://<region>.auth.entire.io` hosts).
 */
export const GITHUB_ACCOUNT_ISSUER = 'https://github.com';

/** Cursor Origin user-confirmation issuer. The subject is the `user_…` id. */
export const CURSOR_ACCOUNT_ISSUER = 'https://api.cursor.com/v1/origin';

/** Macs one Sideboard account may register on the relay. */
export const RELAY_DEVICE_CAP = 3;

export type RelaySignInIdentity = {
  issuer: string;
  subject: string;
  email: string | null;
  emailVerified: boolean;
};

export type RelaySignInResult = {
  accountId: string;
  credential: string;
  email: string | null;
};

export type RelayHostAuthorization =
  | { ok: true; accountId: string }
  | { ok: false; message: string };

/** A Mac registered on one Sideboard account. */
export type RelayAccountMac = {
  deviceId: string;
  deviceLabel: string;
  createdAt: number;
};

type IdentityRow = {
  issuer: string;
  subject: string;
  account_id: string;
  email: string | null;
  email_verified: number;
};

type AccountRow = { id: string; device_cap: number };
type DeviceRow = { device_id: string; account_id: string; host_secret_hash: string };

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function sameHash(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

function normalizeEmail(email: string | null | undefined): string | null {
  const trimmed = email?.trim().toLowerCase() ?? '';
  return trimmed || null;
}

export { assertRelayAccountsDurable, longestMountPoint } from './accounts-durable.js';

/**
 * Sideboard accounts on the relay. The file is the source of truth across
 * process restarts. On Fly it lives on a volume so image deploys keep it.
 * Phone pairings are stored on the device row and survive the same deploys.
 * Prompts are not stored here.
 */
export class RelayAccountStore {
  private readonly db: DatabaseSync;

  constructor(
    filePath: string,
    private readonly opts: { onEvent?: AccountEventSink } = {},
  ) {
    mkdirSync(dirname(filePath), { recursive: true });
    this.db = openDatabase(filePath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS accounts (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        device_cap INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS identities (
        issuer TEXT NOT NULL,
        subject TEXT NOT NULL,
        account_id TEXT NOT NULL,
        email TEXT,
        email_verified INTEGER NOT NULL,
        PRIMARY KEY (issuer, subject)
      );
      CREATE INDEX IF NOT EXISTS identities_email ON identities(email);
      CREATE TABLE IF NOT EXISTS credentials (
        token_hash TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS devices (
        device_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        host_secret_hash TEXT NOT NULL,
        device_label TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        session_token_hash TEXT
      );
    `);
    const cols = this.db.prepare('PRAGMA table_info(devices)').all() as { name: string }[];
    if (!cols.some((col) => col.name === 'session_token_hash')) {
      this.db.exec('ALTER TABLE devices ADD COLUMN session_token_hash TEXT');
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS devices_session ON devices(session_token_hash)');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS push_tokens (
        token TEXT NOT NULL,
        device_id TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (token, device_id)
      );
      CREATE INDEX IF NOT EXISTS push_tokens_device ON push_tokens(device_id);
      CREATE TABLE IF NOT EXISTS mcp_hosts (device_id TEXT PRIMARY KEY, label TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
    `);
  }

  close(): void {
    this.db.close();
  }

  /**
   * First sign-in creates an account. The same issuer+subject returns that
   * account. A verified email match attaches a second provider. `linkAccountId`
   * attaches while that account’s credential is already signed in.
   * Each call mints a new Mac credential. Older credentials stay valid.
   */
  signIn(identity: RelaySignInIdentity, linkAccountId?: string | null): RelaySignInResult {
    const issuer = identity.issuer.trim();
    const subject = identity.subject.trim();
    if (!issuer || !subject) throw new Error('Sign-in is missing an identity.');
    const email = normalizeEmail(identity.email);
    const verified = Boolean(identity.emailVerified && email);
    const link = linkAccountId?.trim() || null;

    this.db.exec('BEGIN');
    try {
      const existing = this.db
        .prepare('SELECT account_id, email FROM identities WHERE issuer = ? AND subject = ?')
        .get(issuer, subject) as Pick<IdentityRow, 'account_id' | 'email'> | undefined;
      let accountId: string;
      // A provider this account had not signed in with before.
      let attached = false;
      if (existing) {
        if (link && link !== existing.account_id) {
          throw new Error('That sign-in already belongs to another Sideboard account.');
        }
        accountId = existing.account_id;
        this.requireAccount(accountId);
        if (email) {
          this.db
            .prepare('UPDATE identities SET email = ?, email_verified = ? WHERE issuer = ? AND subject = ?')
            .run(email, verified ? 1 : 0, issuer, subject);
        }
      } else if (link) {
        this.requireAccount(link);
        accountId = link;
        attached = !this.hasProvider(accountId, issuer);
        this.insertIdentity(issuer, subject, accountId, email, verified);
      } else {
        const byEmail = verified ? this.accountIdForVerifiedEmail(email!) : undefined;
        accountId = byEmail ?? randomUUID();
        attached = Boolean(byEmail) && !this.hasProvider(accountId, issuer);
        if (!byEmail) {
          this.db
            .prepare('INSERT INTO accounts (id, created_at, device_cap) VALUES (?, ?, ?)')
            .run(accountId, Date.now(), RELAY_DEVICE_CAP);
        }
        this.insertIdentity(issuer, subject, accountId, email, verified);
      }
      const credential = this.mintCredential(accountId);
      const stored = this.db
        .prepare('SELECT email FROM identities WHERE account_id = ? AND email IS NOT NULL ORDER BY email_verified DESC LIMIT 1')
        .get(accountId) as { email: string | null } | undefined;
      this.db.exec('COMMIT');
      this.opts.onEvent?.('sign_in', { accountId, provider: issuer });
      this.opts.onEvent?.('credential_created', { accountId });
      if (attached) this.opts.onEvent?.('provider_attached', { accountId, provider: issuer });
      return { accountId, credential, email: stored?.email ?? email };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  verifyCredential(token: string): string | null {
    const trimmed = token.trim();
    if (!trimmed) return null;
    const row = this.db
      .prepare('SELECT account_id FROM credentials WHERE token_hash = ?')
      .get(sha256(trimmed)) as { account_id: string } | undefined;
    return row?.account_id ?? null;
  }

  /** Drop one Mac credential. The account and its other Macs stay. */
  logout(token: string): void {
    const trimmed = token.trim();
    if (!trimmed) return;
    this.db.prepare('DELETE FROM credentials WHERE token_hash = ?').run(sha256(trimmed));
  }

  /** Delete the account and every identity, credential, and Mac bound to it. */
  revokeAccount(accountId: string): void {
    const id = accountId.trim();
    if (!id) return;
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM mcp_hosts WHERE device_id IN (SELECT device_id FROM devices WHERE account_id = ?)').run(id);
      // A Mac may register again under another account: its phones' alerts go first.
      this.db.prepare('DELETE FROM push_tokens WHERE device_id IN (SELECT device_id FROM devices WHERE account_id = ?)').run(id);
      this.db.prepare('DELETE FROM devices WHERE account_id = ?').run(id);
      this.db.prepare('DELETE FROM credentials WHERE account_id = ?').run(id);
      this.db.prepare('DELETE FROM identities WHERE account_id = ?').run(id);
      this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
      // Cloud hosts belong to the account too: their sign-in, enrollments and the relay's copies (relay/cloud-store.ts).
      const has = (t: string) => this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
      if (has('cloud_devices')) {
        // S3b: a cloud host's assistant address goes with it, in this transaction.
        this.db.prepare('DELETE FROM mcp_hosts WHERE device_id IN (SELECT device_id FROM cloud_devices WHERE account_id = ?)').run(id);
        for (const t of ['cloud_log', 'cloud_ledger']) this.db.prepare(`DELETE FROM ${t} WHERE device_id IN (SELECT device_id FROM cloud_devices WHERE account_id = ?)`).run(id);
        this.db.prepare('DELETE FROM cloud_devices WHERE account_id = ?').run(id);
        this.db.prepare('DELETE FROM cloud_enrollments WHERE account_id = ?').run(id);
      }
      // Cloud pushes (relay/cloud-push.ts) are keyed by a cloud device, so they go with it.
      for (const t of ['cloud_push_tokens', 'cloud_push_sent', 'cloud_deadlines']) if (has(t) && has('cloud_devices')) this.db.prepare(`DELETE FROM ${t} WHERE device_id NOT IN (SELECT device_id FROM cloud_devices)`).run();
      if (has('cloud_tombstones')) this.db.prepare('DELETE FROM cloud_tombstones WHERE account_id = ?').run(id);
      for (const t of ['account_events', 'cloud_notices', 'account_notice_counts']) if (has(t)) this.db.prepare(`DELETE FROM ${t} WHERE account_id = ?`).run(id);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * Accept `host_register` for a signed-in account. The device row survives
   * process restart, so a later register with a different host secret is rejected
   * and a new device id counts against the cap.
   */
  authorizeHost(input: {
    accountToken: string;
    deviceId: string;
    deviceLabel: string;
    hostSecret: string;
  }): RelayHostAuthorization {
    const deviceId = input.deviceId.trim();
    const hostSecret = input.hostSecret.trim();
    const deviceLabel = input.deviceLabel.trim() || 'This Mac';
    if (!deviceId || !hostSecret) return { ok: false, message: 'sign in required' };
    const accountId = this.verifyCredential(input.accountToken);
    if (!accountId) return { ok: false, message: 'sign in required' };

    this.db.exec('BEGIN');
    try {
      const account = this.db.prepare('SELECT id, device_cap FROM accounts WHERE id = ?').get(accountId) as
        | AccountRow
        | undefined;
      if (!account) {
        this.db.exec('ROLLBACK');
        return { ok: false, message: 'sign in required' };
      }
      const device = this.db
        .prepare('SELECT device_id, account_id, host_secret_hash FROM devices WHERE device_id = ?')
        .get(deviceId) as DeviceRow | undefined;
      const secretHash = sha256(hostSecret);
      if (!device) {
        const count = this.db
          .prepare('SELECT COUNT(*) AS n FROM devices WHERE account_id = ?')
          .get(accountId) as { n: number };
        if (count.n >= account.device_cap) {
          this.db.exec('ROLLBACK');
          return { ok: false, message: 'This account already has the maximum number of Macs.' };
        }
        // No phone has paired with a Mac that is only now registering: a row left for its id is not this account's.
        this.db.prepare('DELETE FROM push_tokens WHERE device_id = ?').run(deviceId);
        this.db
          .prepare(
            'INSERT INTO devices (device_id, account_id, host_secret_hash, device_label, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run(deviceId, accountId, secretHash, deviceLabel, Date.now());
        this.db.exec('COMMIT');
        this.opts.onEvent?.('mac_registered', { accountId, deviceId });
        return { ok: true, accountId };
      }
      if (device.account_id !== accountId) {
        this.db.exec('ROLLBACK');
        return { ok: false, message: 'This Mac is registered to another account.' };
      }
      if (!sameHash(device.host_secret_hash, secretHash)) {
        this.db.exec('ROLLBACK');
        return { ok: false, message: 'host secret rejected' };
      }
      this.db.prepare('UPDATE devices SET device_label = ? WHERE device_id = ?').run(deviceLabel, deviceId);
      this.db.exec('COMMIT');
      return { ok: true, accountId };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /** {@link authorizeHost} that never enrolls (refreshes: a forgotten Mac stays forgotten). */
  verifyHost(input: { accountToken: string; deviceId: string; hostSecret: string }): RelayHostAuthorization {
    const accountId = this.verifyCredential(input.accountToken);
    const device = this.db
      .prepare('SELECT account_id, host_secret_hash FROM devices WHERE device_id = ?')
      .get(input.deviceId.trim()) as Pick<DeviceRow, 'account_id' | 'host_secret_hash'> | undefined;
    if (!accountId) return { ok: false, message: 'sign in required' };
    if (!device || device.account_id !== accountId) return { ok: false, message: 'This Mac is not registered to this account. Sign in again under Settings → Remote.' };
    if (!sameHash(device.host_secret_hash, sha256(input.hostSecret.trim()))) return { ok: false, message: 'host secret rejected' };
    return { ok: true, accountId };
  }

  /**
   * Macs registered on the account that owns `accountToken`.
   * `null` means the credential is missing or no longer valid.
   */
  listMacs(accountToken: string): RelayAccountMac[] | null {
    const accountId = this.verifyCredential(accountToken);
    if (!accountId) return null;
    const rows = this.db
      .prepare(
        'SELECT device_id, device_label, created_at FROM devices WHERE account_id = ? ORDER BY created_at, device_id',
      )
      .all(accountId) as { device_id: string; device_label: string; created_at: number }[];
    return rows.map((row) => ({
      deviceId: row.device_id,
      deviceLabel: row.device_label,
      createdAt: row.created_at,
    }));
  }

  /**
   * Remove one Mac from the signed-in account. The row no longer counts
   * toward the cap. The account and its other credentials stay.
   */
  forgetMac(accountToken: string, deviceId: string): { ok: true } | { ok: false; message: string } {
    const id = deviceId.trim();
    const accountId = this.verifyCredential(accountToken);
    if (!accountId) return { ok: false, message: 'sign in required' };
    if (!id) return { ok: false, message: 'Mac not found' };

    this.db.exec('BEGIN');
    try {
      const device = this.db
        .prepare('SELECT account_id FROM devices WHERE device_id = ?')
        .get(id) as { account_id: string } | undefined;
      if (!device || device.account_id !== accountId) {
        this.db.exec('ROLLBACK');
        return { ok: false, message: 'Mac not found' };
      }
      const phones = this.pushTokensFor(id);
      this.db.prepare('DELETE FROM push_tokens WHERE device_id = ?').run(id);
      this.db.prepare('DELETE FROM mcp_hosts WHERE device_id = ?').run(id);
      this.db.prepare('DELETE FROM devices WHERE device_id = ?').run(id);
      this.db.exec('COMMIT');
      this.opts.onEvent?.('mac_forgotten', { accountId, deviceId: id }, { also: phones });
      return { ok: true };
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * This Mac's public MCP hostname label (`m-` + 12 base32), created on first
   * use. Forgetting the Mac or the account frees it; a new label is random.
   */
  mcpHostLabel(deviceId: string): string {
    const found = this.db.prepare('SELECT label FROM mcp_hosts WHERE device_id = ?').get(deviceId) as { label: string } | undefined;
    if (found) return found.label;
    const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
    const label = `m-${[...randomBytes(12)].map((b) => alphabet[b % 32]).join('')}`;
    this.db.prepare('INSERT INTO mcp_hosts (device_id, label, created_at) VALUES (?, ?, ?)').run(deviceId, label, Date.now());
    return label;
  }

  /** Store a phone pairing when it is created. A later process looks it up on a memory miss. */
  savePhoneSession(deviceId: string, sessionToken: string): void {
    const id = deviceId.trim();
    const token = sessionToken.trim();
    if (!id || !token) return;
    this.db.prepare('UPDATE devices SET session_token_hash = ? WHERE device_id = ?').run(sha256(token), id);
    const device = this.db.prepare('SELECT account_id FROM devices WHERE device_id = ?').get(id) as { account_id: string } | undefined;
    if (device) this.opts.onEvent?.('phone_paired', { accountId: device.account_id, deviceId: id });
  }

  /** Replace every Mac this Expo token should reach. An empty list forgets it. */
  replacePushToken(token: string, deviceIds: string[]): void {
    const id = token.trim();
    if (!id) return;
    const ids = [...new Set(deviceIds.map((row) => row.trim()).filter(Boolean))];
    const now = Date.now();
    let left: string[];
    this.db.exec('BEGIN');
    try {
      const before = this.accountsReaching(id);
      this.db.prepare('DELETE FROM push_tokens WHERE token = ?').run(id);
      const insert = this.db.prepare(
        'INSERT INTO push_tokens (token, device_id, updated_at) VALUES (?, ?, ?)',
      );
      for (const deviceId of ids) insert.run(id, deviceId, now);
      const after = this.accountsReaching(id);
      left = before.filter((accountId) => !after.includes(accountId));
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    for (const accountId of left) this.opts.onEvent?.('phone_unregistered', { accountId }, { except: [id], stopped: [id] });
  }

  /** Accounts with a Mac that alerts this Expo token. */
  private accountsReaching(token: string): string[] {
    const rows = this.db
      .prepare('SELECT DISTINCT d.account_id FROM push_tokens p JOIN devices d ON d.device_id = p.device_id WHERE p.token = ?')
      .all(token) as { account_id: string }[];
    return rows.map((row) => row.account_id);
  }

  pushTokensFor(deviceId: string): string[] {
    const id = deviceId.trim();
    if (!id) return [];
    const rows = this.db
      .prepare('SELECT token FROM push_tokens WHERE device_id = ? ORDER BY updated_at')
      .all(id) as { token: string }[];
    return rows.map((row) => row.token);
  }

  findPhoneSession(sessionToken: string): { deviceId: string; deviceLabel: string } | null {
    const token = sessionToken.trim();
    if (!token) return null;
    const row = this.db
      .prepare('SELECT device_id, device_label FROM devices WHERE session_token_hash = ?')
      .get(sha256(token)) as { device_id: string; device_label: string } | undefined;
    if (!row) return null;
    return { deviceId: row.device_id, deviceLabel: row.device_label };
  }

  private hasProvider(accountId: string, issuer: string): boolean {
    const provider = (value: string) => (value.endsWith('.auth.entire.io') ? 'entire' : value); // one per region
    const rows = this.db.prepare('SELECT issuer FROM identities WHERE account_id = ?').all(accountId) as { issuer: string }[];
    return rows.some((row) => provider(row.issuer) === provider(issuer));
  }

  private requireAccount(accountId: string): void {
    const row = this.db.prepare('SELECT id FROM accounts WHERE id = ?').get(accountId);
    if (!row) throw new Error('That Sideboard account is no longer on the relay.');
  }

  private accountIdForVerifiedEmail(email: string): string | undefined {
    const row = this.db
      .prepare(
        'SELECT account_id FROM identities WHERE email_verified = 1 AND email = ? LIMIT 1',
      )
      .get(email) as { account_id: string } | undefined;
    return row?.account_id;
  }

  private insertIdentity(
    issuer: string,
    subject: string,
    accountId: string,
    email: string | null,
    verified: boolean,
  ): void {
    this.db
      .prepare(
        'INSERT INTO identities (issuer, subject, account_id, email, email_verified) VALUES (?, ?, ?, ?, ?)',
      )
      .run(issuer, subject, accountId, email, verified ? 1 : 0);
  }

  private mintCredential(accountId: string): string {
    const credential = randomBytes(32).toString('hex');
    this.db
      .prepare('INSERT INTO credentials (token_hash, account_id, created_at) VALUES (?, ?, ?)')
      .run(sha256(credential), accountId, Date.now());
    return credential;
  }
}
