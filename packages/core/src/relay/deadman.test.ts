/** The relay's watch on a cloud host that stops checking in, through CloudPush. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateSigningKeyPair, LINE_PREFIX, signLine } from '../cloud/keys.js';
import type { CloudPushMessage } from '../remote/push.js';
import { cloudPushSigningBytes } from './cloud-protocol.js';
import { CloudPush } from './cloud-push.js';
import type { RelayCloudStore } from './cloud-store.js';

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

  /** A relay over the same database: a second call is a redeploy. */
  const open = () =>
    new CloudPush(
      join(dir, 'relay.sqlite'),
      {
        device: (id: string) => (id === DEVICE ? { deviceId: id, accountId: 'a' } : null),
        lockApplies: () => locked,
        evidence: () => ({ enrolledKeys: enrolled }),
        accountFor: () => 'a',
      } as unknown as RelayCloudStore,
      { send: async (messages) => void sent.push(...messages), now: () => now, deadman: { sweepMs: HOUR, graceMs: 5 * MIN } },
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
    relay = open();
    const key = generateSigningKeyPair();
    enrolled.push(key.publicKey);
    const fields = { deviceId: DEVICE, token: 'ExponentPushToken[deadline-phone]', keyId: key.publicKey, on: true };
    expect(relay.register({ type: 'cloud_push_register', ...fields, sig: signLine(key.secretKey, LINE_PREFIX.push, cloudPushSigningBytes(fields)) })).toBeNull();
  });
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
