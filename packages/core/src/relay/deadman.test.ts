/** The relay's watch on a cloud host that stops checking in, through CloudPush. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateSigningKeyPair, LINE_PREFIX, signLine } from '../cloud/keys.js';
import { ExpoRejected, type CloudPushMessage } from '../remote/push.js';
import { cloudPushSigningBytes } from './cloud-protocol.js';
import { CloudPush } from './cloud-push.js';
import type { RelayCloudStore } from './cloud-store.js';
import { openDatabase } from './cloud-store-db.js';

const DEVICE = 'cloud-one';
const MIN = 60_000;
const HOUR = 60 * MIN;
const MISSED = 'Your cloud missed an automation check';

describe('the relay’s deadline for a cloud host', () => {
  let dir: string;
  let now: number;
  let sent: CloudPushMessage[];
  let locked: boolean;
  let enrolled: string[];
  let relay: CloudPush;
  let macPhones: string[];
  let events: string[];
  let down: Error | null;
  let logged: string[];
  let deleted: boolean;

  /** A relay over the same database: a second call is a redeploy. */
  const open = () =>
    new CloudPush(
      join(dir, 'relay.sqlite'),
      {
        device: (id: string) => (id === DEVICE && !deleted ? { deviceId: id, accountId: 'a' } : null),
        lockApplies: () => locked,
        evidence: () => ({ enrolledKeys: enrolled }),
        accountFor: () => 'a',
        accountPushTokens: () => macPhones,
      } as unknown as RelayCloudStore,
      {
        send: async (messages) => {
          if (down) throw down;
          sent.push(...messages);
        },
        now: () => now,
        deadman: { sweepMs: HOUR, graceMs: 5 * MIN },
        onEvent: (event) => events.push(event),
        onLog: (line) => logged.push(line),
      },
    );

  /** Time passes, and the relay looks. */
  const later = async (ms: number) => {
    now += ms;
    await relay.sweepDeadlines();
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deadman-'));
    now = 1_000_000;
    sent = [];
    locked = false;
    enrolled = [];
    macPhones = [];
    events = [];
    down = null;
    logged = [];
    deleted = false;
    relay = open();
    register();
  });

  /** A phone enrolled on the host asks for its alerts. */
  function register() {
    const wasLocked = locked;
    locked = false;
    const key = generateSigningKeyPair();
    enrolled.push(key.publicKey);
    const fields = { deviceId: DEVICE, token: 'ExponentPushToken[deadline-phone]', keyId: key.publicKey, on: true };
    expect(relay.register({ type: 'cloud_push_register', ...fields, sig: signLine(key.secretKey, LINE_PREFIX.push, cloudPushSigningBytes(fields)) })).toBeNull();
    locked = wasLocked;
  }
  afterEach(() => {
    relay.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('says nothing while the host checks in, and once when it stops, then daily', async () => {
    for (let i = 0; i < 5; i++) {
      relay.deadline(DEVICE, 15 * MIN);
      await later(10 * MIN);
    }
    expect(sent).toEqual([]);
    await later(6 * MIN);
    expect(sent.map((m) => m.body)).toEqual([MISSED]);
    await later(23 * HOUR);
    expect(sent).toHaveLength(1);
    await later(2 * HOUR);
    expect(sent).toHaveLength(2);
  });

  it('stops after two weeks of a host that never comes back', async () => {
    relay.deadline(DEVICE, 15 * MIN);
    for (let i = 0; i < 20; i++) await later(25 * HOUR);
    expect(sent).toHaveLength(14);
  });

  it('keeps the deadline over a redeploy, and gives the host a moment to check in first', async () => {
    relay.deadline(DEVICE, 15 * MIN);
    relay.close();
    now += HOUR;
    relay = open();
    await relay.sweepDeadlines();
    expect(sent).toEqual([]);
    await later(5 * MIN + 1);
    expect(sent.map((m) => m.body)).toEqual([MISSED]);
  });

  it('is quiet when the host checks in after a redeploy', async () => {
    relay.deadline(DEVICE, 15 * MIN);
    relay.close();
    now += HOUR;
    relay = open();
    relay.deadline(DEVICE, 15 * MIN);
    await later(6 * MIN);
    expect(sent).toEqual([]);
  });

  const bodies = () => sent.map((m) => m.body);
  const ENDED = 'Your cloud stopped expecting automation checks after missing one';
  const REMOVED = 'A cloud host was removed from your account';

  it('says so when a host ends a watch that is overdue, and not when it is on time', async () => {
    relay.deadline(DEVICE, null);
    expect(events).toEqual([]);
    relay.deadline(DEVICE, 15 * MIN);
    relay.deadline(DEVICE, null);
    expect(events).toEqual(['cloud_watch_cleared']);
    expect(sent).toEqual([]);
    relay.deadline(DEVICE, 15 * MIN);
    await later(16 * MIN);
    relay.deadline(DEVICE, null);
    expect(bodies()).toEqual([MISSED, ENDED]);
    // A host that keeps doing it is heard once in a while.
    relay.deadline(DEVICE, MIN);
    now += 2 * MIN;
    relay.deadline(DEVICE, null);
    expect(bodies()).toEqual([MISSED, ENDED]);
  });

  it('records the last of the two weeks', async () => {
    relay.deadline(DEVICE, 15 * MIN);
    for (let i = 0; i < 13; i++) await later(25 * HOUR);
    expect(events).toEqual([]);
    await later(25 * HOUR);
    await later(25 * HOUR);
    expect(events).toEqual(['cloud_watch_ended']);
  });

  it('tells each phone on the account once, and none removed from the host', async () => {
    macPhones = ['ExponentPushToken[deadline-phone]', 'ExponentPushToken[another-phone]', 'not a token'];
    relay.notice('removed', DEVICE, 'a');
    expect(sent.map((m) => m.to)).toEqual(['ExponentPushToken[deadline-phone]', 'ExponentPushToken[another-phone]']);
    sent = [];
    macPhones = [];
    enrolled = [];
    relay.notice('removed', DEVICE, 'a');
    expect(sent).toEqual([]);
  });

  it('keeps a notice Expo did not take, over forgetting the host and a redeploy', async () => {
    down = new Error('Expo push HTTP 503');
    relay.notice('removed', DEVICE, 'a');
    relay.forget(DEVICE);
    await relay.sweepNotices();
    relay.close();
    down = null;
    relay = open();
    now += 2 * MIN;
    await relay.sweepNotices();
    await relay.sweepNotices();
    expect(bodies()).toEqual([REMOVED]);
  });

  it('sends nothing once a notice is a day old, even when Expo is back', async () => {
    down = new Error('Expo push HTTP 503');
    relay.notice('removed', DEVICE, 'a');
    await relay.sweepNotices();
    down = null;
    now += 25 * HOUR;
    await relay.sweepNotices();
    expect(sent).toEqual([]);
  });

  /** The relay's database refuses a new notice until the returned function is called. */
  function refuseNotices() {
    const db = openDatabase(join(dir, 'relay.sqlite'));
    db.exec("CREATE TRIGGER refuse BEFORE INSERT ON cloud_notices BEGIN SELECT RAISE(ABORT, 'disk full'); END");
    return () => {
      db.exec('DROP TRIGGER refuse');
      db.close();
    };
  }

  it('records an overdue watch ending, and keeps the watch, when its notice cannot be queued', async () => {
    relay.deadline(DEVICE, 15 * MIN);
    now += 16 * MIN;
    const allow = refuseNotices();
    expect(() => relay.deadline(DEVICE, null)).toThrow('disk full');
    expect(events).toEqual(['cloud_watch_cleared']);
    expect(sent).toEqual([]);
    allow();
    // The host's next word finds the watch still there.
    relay.deadline(DEVICE, null);
    expect(bodies()).toEqual([ENDED]);
  });

  it('keeps nothing for a host whose account is gone', async () => {
    deleted = true;
    relay.deadline(DEVICE, 15 * MIN);
    deleted = false;
    await later(HOUR);
    relay.deadline(DEVICE, null);
    expect(sent).toEqual([]);
    expect(events).toEqual([]);
  });

  it('logs a push failure in fixed words, without Expo’s own', async () => {
    down = new ExpoRejected('"ExponentPushToken[deadline-phone]" is not a registered push notification recipient');
    relay.notice('removed', DEVICE, 'a');
    await relay.sweepNotices();
    down = new Error('connect failed for ExponentPushToken[deadline-phone]');
    relay.notice('removed', DEVICE, 'a');
    await relay.sweepNotices();
    expect(await relay.send(DEVICE, 'needs_you', 'one')).toBe('retry');
    expect(logged).toEqual(['push: rejected by Expo', 'push: not sent', 'push: not sent']);
  });

  it('tells the phones of a Lock only when the host is not then forgotten', async () => {
    const LOCKED = 'Your cloud was locked and has stopped sending alerts';
    locked = true;
    relay.notice('locked', DEVICE, 'a', { after: 2 * MIN });
    relay.forget(DEVICE);
    now += 3 * MIN;
    await relay.sweepNotices();
    expect(sent).toEqual([]);
    register();
    relay.notice('locked', DEVICE, 'a', { after: 2 * MIN });
    relay.notice('locked', DEVICE, 'a', { after: 2 * MIN });
    await relay.sweepNotices();
    expect(sent).toEqual([]);
    now += 3 * MIN;
    await relay.sweepNotices();
    expect(bodies()).toEqual([LOCKED]);
  });

  it('forgets one the host withdraws, or a host that is removed', async () => {
    relay.deadline(DEVICE, 15 * MIN);
    relay.deadline(DEVICE, null);
    await later(HOUR);
    relay.deadline(DEVICE, 15 * MIN);
    relay.forget(DEVICE);
    await later(HOUR);
    expect(sent).toEqual([]);
  });
});
