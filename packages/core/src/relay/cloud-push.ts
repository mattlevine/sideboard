import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { toB64url } from '../cloud/encoding.js';
import { LINE_PREFIX, verifyLine } from '../cloud/keys.js';
import { cloudPushMessage, ExpoRejected, isExpoPushToken, pushFailure, type CloudPushMessage } from '../remote/push.js';
import { cloudPushSigningBytes, type AccountNoticeKind, type CloudClientMessage, type CloudPushKind, type CloudPushResult } from './cloud-protocol.js';
import type { AccountEventName, AccountEventSink } from './account-events.js';
import { AccountNoticeCounts } from './account-notice-counts.js';
import { openDatabase } from './cloud-store-db.js';
import { DEADMAN_SWEEP_MS, DeadMan } from './deadman.js';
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
/** Account notices, per account and kind: enough for two Macs set up together, not for a loop. */
const ACCOUNT_LIMIT = [
  { max: 2, windowMs: 15 * 60_000 },
  { max: 6, windowMs: 24 * 3_600_000 },
] as const;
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
  // Never held back: each cloud host leaves an account once.
  removed: [],
  watch_ended: [
    { max: 1, windowMs: 15 * 60_000 },
    { max: 6, windowMs: 24 * 3_600_000 },
  ],
  // Several devices can each sign a Lock.
  locked: [{ max: 1, windowMs: 24 * 3_600_000 }],
  signed_in: ACCOUNT_LIMIT,
  provider_added: ACCOUNT_LIMIT,
  mac_added: ACCOUNT_LIMIT,
  mac_removed: ACCOUNT_LIMIT,
  phone_added: ACCOUNT_LIMIT,
  phone_off: ACCOUNT_LIMIT,
  cloud_off: ACCOUNT_LIMIT,
  cloud_phone_removed: ACCOUNT_LIMIT,
  cloud_phone_replaced: ACCOUNT_LIMIT,
};
/** Turning everything off drops the Mac alerts and then the cloud ones: the first notice covers this long. */
const STOPPED_ONCE_MS = 10 * 60_000;
/** The account events the account's phones are told about. */
const ACCOUNT_NOTICES: Partial<Record<AccountEventName, AccountNoticeKind>> = {
  credential_created: 'signed_in',
  provider_attached: 'provider_added',
  mac_registered: 'mac_added',
  mac_forgotten: 'mac_removed',
  phone_paired: 'phone_added',
  phone_unregistered: 'phone_off',
  cloud_phone_removed: 'cloud_phone_removed',
  cloud_phone_replaced: 'cloud_phone_replaced',
  cloud_alerts_off: 'cloud_off',
};
/** Sent ids are kept this long, so a host that lost an answer and asks again alerts nobody twice. */
const KEEP_MS = 30 * 24 * 3_600_000;
/** A normal Lock forgets the host within seconds, which drops the notice. */
export const LOCK_NOTICE_MS = 2 * 60_000;
/** A notice Expo will not take is tried again each minute for a day. */
const NOTICE_RETRY_MS = 60_000;
const NOTICE_KEEP_MS = 24 * 3_600_000;
/** Expo takes at most this many messages in a request. */
const NOTICE_BATCH = 100;

type HostNotice = 'removed' | 'watch_ended' | 'locked';
type Notice = { push_id: string; kind: HostNotice | AccountNoticeKind; tokens: string; created_at: number };

type Register = Extract<CloudClientMessage, { type: 'cloud_push_register' }>;

export class CloudPush {
  private readonly db: DatabaseSync;
  private readonly sending = new Map<string, Promise<CloudPushResult>>();
  private readonly deadman: DeadMan;
  private readonly noticeTimer: ReturnType<typeof setInterval>;
  private readonly noticing = new Set<string>();
  private readonly counts: AccountNoticeCounts;
  /** When the phones were last told that a phone's Mac alerts stopped, by account and token. */
  private readonly toldStopped = new Map<string, number>();
  private closed = false;

  constructor(
    filePath: string,
    private readonly store: RelayCloudStore,
    private readonly opts: {
      send: (messages: CloudPushMessage[]) => Promise<void>;
      now?: () => number;
      onLog?: (line: string) => void;
      /** How often missed check-ins are looked for, and the grace after a start (tests). */
      deadman?: { sweepMs?: number; graceMs?: number };
      onEvent?: AccountEventSink;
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
      CREATE TABLE IF NOT EXISTS cloud_notices (
        push_id TEXT PRIMARY KEY,
        account_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        tokens TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        next_at INTEGER NOT NULL
      );
    `);
    // Left unanswered by a relay that stopped mid-send: not known to have gone, so the host's next ask sends it.
    this.db.exec('DELETE FROM cloud_push_sent WHERE answered = 0');
    this.counts = new AccountNoticeCounts(this.db);
    this.counts.purge(this.now());
    this.deadman = new DeadMan(this.db, {
      push: (deviceId, id) => this.send(deviceId, 'missed', id),
      now: () => this.now(),
      ...opts.deadman,
      ...(opts.onLog ? { onLog: opts.onLog } : {}),
      onEnded: (deviceId) => opts.onEvent?.('cloud_watch_ended', { accountId: this.store.device(deviceId)?.accountId, deviceId }),
    });
    this.noticeTimer = setInterval(() => void this.sweepNotices(), opts.deadman?.sweepMs ?? DEADMAN_SWEEP_MS);
    this.noticeTimer.unref?.();
  }

  /**
   * A host's next check-in (deadman.ts). Null ends the watch, and that is
   * recorded whether or not a notice can be queued. An overdue watch tells the
   * account's phones, and is deleted only together with queueing that.
   */
  deadline(deviceId: string, within: number | null): void {
    // Its account may just have been deleted: nothing is kept for it.
    const accountId = this.store.device(deviceId)?.accountId;
    if (!accountId) return;
    if (within !== null) return this.deadman.set(deviceId, within);
    const ended = this.deadman.ended(deviceId);
    if (!ended) return;
    this.opts.onEvent?.('cloud_watch_cleared', { accountId, deviceId, reason: 'host' });
    if (ended === 'overdue') this.notice('watch_ended', deviceId, accountId, { also: () => this.deadman.forget(deviceId) });
    else this.deadman.forget(deviceId);
  }

  /**
   * Tell the account's phones something the relay knows about a cloud host:
   * those with alerts on for a Mac, and those enrolled on the host. Kept until
   * Expo takes it. Call before forgetting the host, which drops its phones.
   * `also` is written in the same transaction, so neither lands without the other.
   */
  notice(kind: HostNotice, deviceId: string, accountId: string, { after = 0, also }: { after?: number; also?: () => void } = {}): void {
    // Read first: the store has its own connection, which cannot write during this one's transaction.
    const tokens = this.limited(deviceId, kind, this.now()) ? [] : this.recipients(deviceId, accountId);
    this.queue(kind, accountId, tokens, { deviceId, after, ...(also ? { also } : {}) });
  }

  /**
   * Tell the account's phones of an account event. Who they are is read now, as
   * the event is recorded, so nothing registered or dropped afterwards changes it.
   */
  accountEvent: AccountEventSink = (event, ids, phones = {}) => {
    const kind = ACCOUNT_NOTICES[event];
    const accountId = ids.accountId;
    // A Mac that no phone had alerts on for leaves every registration as it was.
    if (this.closed || !kind || !accountId || (kind === 'mac_removed' && !phones.also?.length)) return;
    const now = this.now();
    for (const [told, at] of this.toldStopped) if (now - at >= STOPPED_ONCE_MS) this.toldStopped.delete(told);
    const stopped = phones.stopped ?? [];
    const macs = this.store.accountPushTokens(accountId);
    // Just told that this phone's Mac alerts stopped: its cloud ones going too is the same action.
    if (kind === 'cloud_off' && stopped.every((token) => !macs.includes(token) && this.toldStopped.has(`${accountId}\n${token}`))) return;
    if (this.counts.over(accountId, kind, CLOUD_PUSH_LIMITS[kind], now)) return;
    const cloud = this.store.devicesFor(accountId).flatMap((device) => this.tokens(device.deviceId));
    const all = new Set([...(phones.also ?? []), ...macs, ...cloud]);
    for (const token of phones.except ?? []) all.delete(token);
    const tokens = [...all].filter(isExpoPushToken);
    this.queue(kind, accountId, tokens);
    if (kind === 'phone_off' && tokens.length > 0) for (const token of stopped) this.toldStopped.set(`${accountId}\n${token}`, now);
  };

  /** After new log entries: a phone with alerts on that left the host. Its row goes, and the other phones are told. */
  dropRemoved(deviceId: string): void {
    const accountId = this.store.device(deviceId)?.accountId;
    // A Lock removes every phone and says so itself (`locked`, `removed`).
    if (!accountId || this.store.lockApplies(deviceId)) return;
    const enrolled = this.enrolled(deviceId);
    const rows = this.db.prepare('SELECT key_id, token FROM cloud_push_tokens WHERE device_id = ?').all(deviceId) as { key_id: string; token: string }[];
    const gone = rows.filter((row) => !enrolled.has(row.key_id));
    if (gone.length === 0) return;
    for (const row of gone) this.db.prepare('DELETE FROM cloud_push_tokens WHERE device_id = ? AND key_id = ?').run(deviceId, row.key_id);
    this.opts.onEvent?.('cloud_phone_removed', { accountId, deviceId }, { except: gone.map((row) => row.token) });
  }

  /** Record what a registration took from a cloud host's alerts: `before` is what `tokens` read ahead of it. */
  private registrationLost(event: 'cloud_alerts_off' | 'cloud_phone_replaced', deviceId: string, before: string[], by?: string): void {
    const after = this.tokens(deviceId);
    const lost = before.filter((token) => !after.includes(token));
    const accountId = this.store.device(deviceId)?.accountId;
    if (lost.length === 0 || !accountId) return;
    // Turned off: the phone that did it is not told. Replaced: the one that lost its alerts is, the new one is not.
    const phones = by === undefined ? { except: lost, stopped: lost } : { also: lost, except: [by] };
    this.opts.onEvent?.(event, { accountId, deviceId }, phones);
  }

  /**
   * Keep a notice until Expo takes it, one row for each request's worth of
   * phones, and count it once: against its cloud host, or else the account.
   * With no phone to tell, nothing is kept and no limit is used up.
   */
  private queue(kind: Notice['kind'], accountId: string, tokens: string[], { deviceId = '', after = 0, also }: { deviceId?: string; after?: number; also?: () => void } = {}): void {
    const now = this.now();
    const newId = () => toB64url(randomBytes(16));
    this.db.exec('BEGIN');
    try {
      also?.();
      if (tokens.length > 0) {
        if (deviceId) this.db.prepare('INSERT INTO cloud_push_sent (device_id, push_id, kind, sent_at, answered) VALUES (?, ?, ?, ?, 1)').run(deviceId, newId(), kind, now);
        else this.counts.add(accountId, kind, now);
        const insert = this.db.prepare('INSERT INTO cloud_notices (push_id, account_id, device_id, kind, tokens, created_at, next_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
        for (let i = 0; i < tokens.length; i += NOTICE_BATCH) insert.run(newId(), accountId, deviceId, kind, JSON.stringify(tokens.slice(i, i + NOTICE_BATCH)), now, now + after);
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    void this.sweepNotices();
  }

  private recipients(deviceId: string, accountId: string): string[] {
    const enrolled = new Set(this.store.evidence(deviceId)?.enrolledKeys ?? []);
    const rows = this.db.prepare('SELECT key_id, token FROM cloud_push_tokens WHERE device_id = ? ORDER BY updated_at').all(deviceId) as { key_id: string; token: string }[];
    const cloud = rows.filter((row) => enrolled.has(row.key_id)).map((row) => row.token);
    return [...new Set([...cloud, ...this.store.accountPushTokens(accountId)])].filter(isExpoPushToken);
  }

  /** Send every notice that is due. Each is handed to Expo before this first waits. */
  async sweepNotices(): Promise<void> {
    if (this.closed) return;
    try {
      this.counts.purge(this.now());
      const rows = this.db.prepare('SELECT push_id, kind, tokens, created_at FROM cloud_notices WHERE next_at <= ?').all(this.now()) as Notice[];
      await Promise.all(rows.map((row) => this.sendNotice(row)));
    } catch (err) {
      this.opts.onLog?.(`push: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async sendNotice(row: Notice): Promise<void> {
    if (this.noticing.has(row.push_id)) return;
    this.noticing.add(row.push_id);
    try {
      // Checked before sending: a day old is too late, however it got that old.
      if (this.now() - row.created_at >= NOTICE_KEEP_MS) {
        this.db.prepare('DELETE FROM cloud_notices WHERE push_id = ?').run(row.push_id);
        return;
      }
      let again = false;
      try {
        const tokens = JSON.parse(row.tokens) as string[];
        await this.opts.send(tokens.map((to) => cloudPushMessage({ to, id: row.push_id, kind: row.kind })));
      } catch (err) {
        this.opts.onLog?.(`push: ${pushFailure(err)}`);
        again = !(err instanceof ExpoRejected);
      }
      if (this.closed) return;
      if (again) this.db.prepare('UPDATE cloud_notices SET next_at = ? WHERE push_id = ?').run(this.now() + NOTICE_RETRY_MS, row.push_id);
      else this.db.prepare('DELETE FROM cloud_notices WHERE push_id = ?').run(row.push_id);
    } finally {
      this.noticing.delete(row.push_id);
    }
  }

  /** Push for every check-in that is overdue now (the timer does this too). */
  sweepDeadlines(): Promise<void> {
    return this.deadman.sweep();
  }

  close(): void {
    this.closed = true;
    clearInterval(this.noticeTimer);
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
      const before = this.tokens(msg.deviceId);
      this.db.prepare('DELETE FROM cloud_push_tokens WHERE device_id = ? AND key_id = ?').run(msg.deviceId, msg.keyId);
      this.registrationLost('cloud_alerts_off', msg.deviceId, before);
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
    const before = this.tokens(device.deviceId);
    // One row per key and per token: a new token replaces the old, and a phone added again keeps one.
    this.db.prepare('DELETE FROM cloud_push_tokens WHERE device_id = ? AND (key_id = ? OR token = ?)').run(device.deviceId, msg.keyId, msg.token);
    const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM cloud_push_tokens WHERE device_id = ?').get(device.deviceId) as { n: number };
    if (n >= CLOUD_PUSH_PHONES) return 'too many phones';
    this.db.prepare('INSERT INTO cloud_push_tokens (device_id, key_id, token, updated_at) VALUES (?, ?, ?, ?)').run(device.deviceId, msg.keyId, msg.token, this.now());
    this.registrationLost('cloud_phone_replaced', device.deviceId, before, msg.token);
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
    if (this.limited(deviceId, kind, now)) return 'limited';
    this.db.prepare('INSERT INTO cloud_push_sent (device_id, push_id, kind, sent_at) VALUES (?, ?, ?, ?)').run(deviceId, id, kind, now);
    try {
      await this.opts.send(tokens.map((to) => cloudPushMessage({ to, id, kind })));
    } catch (err) {
      this.opts.onLog?.(`push: ${pushFailure(err)}`);
      if (!(err instanceof ExpoRejected)) {
        // Expo took nothing: the id is free again and the host asks later.
        this.db.prepare('DELETE FROM cloud_push_sent WHERE device_id = ? AND push_id = ?').run(deviceId, id);
        return 'retry';
      }
    }
    this.db.prepare('UPDATE cloud_push_sent SET answered = 1 WHERE device_id = ? AND push_id = ?').run(deviceId, id);
    return 'sent';
  }

  private limited(deviceId: string, kind: CloudPushKind, now: number): boolean {
    return CLOUD_PUSH_LIMITS[kind].some(({ max, windowMs }) => {
      const { n } = this.db.prepare('SELECT COUNT(*) AS n FROM cloud_push_sent WHERE device_id = ? AND kind = ? AND sent_at > ?').get(deviceId, kind, now - windowMs) as { n: number };
      return n >= max;
    });
  }

  /** The relay forgot this cloud host. */
  forget(deviceId: string): void {
    this.db.prepare('DELETE FROM cloud_push_tokens WHERE device_id = ?').run(deviceId);
    this.db.prepare('DELETE FROM cloud_push_sent WHERE device_id = ?').run(deviceId);
    // The removal notice says it now.
    this.db.prepare("DELETE FROM cloud_notices WHERE device_id = ? AND kind = 'locked'").run(deviceId);
    this.deadman.forget(deviceId);
  }
}
