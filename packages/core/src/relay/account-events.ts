import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from './cloud-store-db.js';

/**
 * The relay's record of what changed on an account (docs/system/relay-account-events.md).
 *
 * Every event is one log line of ids. Keeping events in the relay's database,
 * and recording the client's IP address, are each off unless the environment
 * turns them on.
 */

export type AccountEventName =
  | 'sign_in'
  | 'credential_created'
  | 'provider_attached'
  | 'mac_registered'
  | 'mac_forgotten'
  | 'phone_paired'
  | 'phone_unregistered'
  | 'cloud_phone_removed'
  | 'cloud_phone_replaced'
  | 'cloud_alerts_off'
  | 'cloud_enrolled'
  | 'cloud_locked'
  | 'cloud_forgotten'
  | 'cloud_watch_cleared'
  | 'cloud_watch_ended';

/** Ids only: never a token, an email or a name. */
export type AccountEventIds = { accountId?: string; deviceId?: string; provider?: string; reason?: string };

/**
 * Expo tokens an event's notice also goes to, leaves out, or is about having
 * stopped. Never logged or kept with the event.
 */
export type AccountEventPhones = { also?: string[]; except?: string[]; stopped?: string[] };

export type AccountEventSink = (event: AccountEventName, ids: AccountEventIds, phones?: AccountEventPhones) => void;

export const ACCOUNT_EVENT_KEEP_MS = 30 * 24 * 3_600_000;
/** Kept per account and event in a day, so one repeating client cannot fill the volume. */
export const ACCOUNT_EVENTS_PER_DAY = 200;
const PURGE_MS = 3_600_000;

/** Some ids come from a client. Anything else (a space, an `@`, a newline) is not written. */
const SAFE = /^[A-Za-z0-9_.:/-]{1,100}$/;
const clean = (value: string | undefined): string => (!value ? '' : SAFE.test(value) ? value : 'invalid');

export class AccountEvents {
  private readonly address = new AsyncLocalStorage<string>();
  private readonly db: DatabaseSync | null;
  private readonly timer: ReturnType<typeof setInterval> | null = null;
  private readonly now: () => number;
  private readonly store: boolean;
  private readonly ips: boolean;
  private readonly onLog: (line: string) => void;
  private listener: AccountEventSink | null = null;

  constructor(opts: {
    /** The relay's database, or '' for none. Opened even with `store` off, so rows kept earlier still expire. */
    filePath: string;
    /** Keep events 30 days. Defaults to `SIDEBOARD_RELAY_STORE_EVENTS=1`. */
    store?: boolean;
    /** Record client IP addresses. Defaults to `SIDEBOARD_RELAY_EVENT_IPS=1`. */
    ips?: boolean;
    onLog: (line: string) => void;
    now?: () => number;
  }) {
    this.now = opts.now ?? Date.now;
    this.store = opts.store ?? process.env.SIDEBOARD_RELAY_STORE_EVENTS === '1';
    this.ips = opts.ips ?? process.env.SIDEBOARD_RELAY_EVENT_IPS === '1';
    this.onLog = opts.onLog;
    if (!opts.filePath) {
      this.db = null;
      return;
    }
    mkdirSync(dirname(opts.filePath), { recursive: true });
    this.db = openDatabase(opts.filePath);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS account_events (
        at INTEGER NOT NULL,
        event TEXT NOT NULL,
        account_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        reason TEXT NOT NULL,
        ip TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS account_events_account ON account_events(account_id, event, at);
      CREATE INDEX IF NOT EXISTS account_events_at ON account_events(at);
    `);
    this.purge();
    this.timer = setInterval(() => this.purge(), PURGE_MS);
    this.timer.unref?.();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.db?.close();
  }

  /** Run `fn` for a client at `ip`: events it records carry that address, when addresses are on. */
  from<T>(ip: string, fn: () => T): T {
    return this.ips ? this.address.run(ip, fn) : fn();
  }

  /** Also hand every event to `listener`: the account's phones hear of some (cloud-push.ts). */
  listen(listener: AccountEventSink): void {
    this.listener = listener;
  }

  /** Never throws: a record that cannot be written must not fail what it records. */
  readonly record: AccountEventSink = (event, ids, phones) => {
    try {
      this.listener?.(event, ids, phones);
    } catch (err) {
      this.onLog(`account notice not queued: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      const account = clean(ids.accountId);
      const device = clean(ids.deviceId);
      const provider = clean(ids.provider);
      const reason = clean(ids.reason);
      const ip = clean(this.address.getStore());
      const fields = Object.entries({ account, device, provider, reason, ip })
        .filter(([, value]) => value)
        .map(([key, value]) => `${key}=${value}`);
      this.onLog([`account event: ${event}`, ...fields].join(' '));
      if (!this.store || !this.db) return;
      const at = this.now();
      const { n } = this.db
        .prepare('SELECT COUNT(*) AS n FROM account_events WHERE account_id = ? AND event = ? AND at > ?')
        .get(account, event, at - 24 * 3_600_000) as { n: number };
      if (n >= ACCOUNT_EVENTS_PER_DAY) return;
      this.db
        .prepare('INSERT INTO account_events (at, event, account_id, device_id, provider, reason, ip) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(at, event, account, device, provider, reason, ip);
    } catch (err) {
      this.onLog(`account event not kept: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  /** Drop events older than 30 days. */
  purge(): void {
    try {
      this.db?.prepare('DELETE FROM account_events WHERE at <= ?').run(this.now() - ACCOUNT_EVENT_KEEP_MS);
    } catch (err) {
      this.onLog(`account events not purged: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}
