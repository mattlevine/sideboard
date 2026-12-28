import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { admission, ADMISSION_KINDS, pushAllowed, type HostState } from '../cloud/host/host-admission.js';
import { generateSigningKeyPair, LINE_PREFIX, signLine } from '../cloud/keys.js';
import { ExpoRejected, type CloudPushMessage } from '../remote/push.js';
import { cloudPushSigningBytes } from './cloud-protocol.js';
import { CLOUD_PUSH_PHONES, CloudPush } from './cloud-push.js';
import type { RelayCloudStore } from './cloud-store.js';

const DEVICE = 'cloud-one';

describe('relay cloud pushes', () => {
  let dir: string;
  let now: number;
  let sent: CloudPushMessage[][];
  let fail: Error | null;
  let hang: boolean;
  let open: () => CloudPush;
  let locked: boolean;
  let enrolled: string[];
  let push: CloudPush;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'cloud-push-'));
    now = 1_000_000;
    sent = [];
    fail = null;
    hang = false;
    locked = false;
    enrolled = [];
    const store = {
      device: (id: string) => (id === DEVICE ? { deviceId: id, accountId: 'a' } : null),
      lockApplies: () => locked,
      evidence: () => ({ enrolledKeys: enrolled }),
      accountFor: () => 'a',
    } as unknown as RelayCloudStore;
    open = () =>
      new CloudPush(join(dir, 'relay.sqlite'), store, {
        send: async (messages) => {
          if (fail) throw fail;
          if (hang) return new Promise<never>(() => {});
          sent.push(messages);
        },
        now: () => now,
      });
    push = open();
  });
  afterEach(() => {
    push.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function register(n = 0) {
    const key = generateSigningKeyPair();
    enrolled.push(key.publicKey);
    const fields = { deviceId: DEVICE, token: `ExponentPushToken[phone-number-${n}]`, keyId: key.publicKey, on: true };
    return push.register({ type: 'cloud_push_register', ...fields, sig: signLine(key.secretKey, LINE_PREFIX.push, cloudPushSigningBytes(fields)) });
  }

  it('sends one id once, however often it is asked', async () => {
    expect(register()).toBeNull();
    const both = await Promise.all([push.send(DEVICE, 'needs_you', 'one'), push.send(DEVICE, 'needs_you', 'one')]);
    expect(both).toEqual(['sent', 'sent']);
    expect(await push.send(DEVICE, 'needs_you', 'one')).toBe('duplicate');
    expect(sent).toHaveLength(1);
  });

  it('limits each kind, and lets the next one through when the window has passed', async () => {
    register();
    for (let i = 0; i < 10; i++) expect(await push.send(DEVICE, 'needs_you', `n${i}`)).toBe('sent');
    expect(await push.send(DEVICE, 'needs_you', 'n10')).toBe('limited');
    expect(await push.send(DEVICE, 'waiting', 'w0')).toBe('sent');
    expect(await push.send(DEVICE, 'waiting', 'w1')).toBe('limited');
    now += 10 * 60_000 + 1;
    expect(await push.send(DEVICE, 'needs_you', 'n10')).toBe('sent');
    // A second restart soon after the first: quiet for 15 minutes at most.
    expect(await push.send(DEVICE, 'waiting', 'w1')).toBe('limited');
    now += 5 * 60_000;
    expect(await push.send(DEVICE, 'waiting', 'w1')).toBe('sent');
  });

  it('sends an unanswered id again after a relay restart, and not an answered one', async () => {
    register();
    expect(await push.send(DEVICE, 'needs_you', 'answered')).toBe('sent');
    hang = true;
    void push.send(DEVICE, 'needs_you', 'mid-send');
    push.close();
    hang = false;
    push = open();
    expect(await push.send(DEVICE, 'needs_you', 'answered')).toBe('duplicate');
    expect(await push.send(DEVICE, 'needs_you', 'mid-send')).toBe('sent');
    expect(sent).toHaveLength(2);
  });

  it('counts asks apart from notices, and shows both as the same alert', async () => {
    register();
    for (let i = 0; i < 10; i++) expect(await push.send(DEVICE, 'ask', `a${i}`)).toBe('sent');
    expect(await push.send(DEVICE, 'ask', 'a10')).toBe('limited');
    expect(await push.send(DEVICE, 'needs_you', 'budget')).toBe('sent');
    const [asked, notice] = [sent[0]![0]!, sent.at(-1)![0]!];
    expect([asked.body, asked.data.kind]).toEqual([notice.body, notice.data.kind]);
  });

  it('frees the id when Expo took nothing, and keeps it when Expo turned one message down', async () => {
    register();
    fail = new Error('Expo push HTTP 503');
    expect(await push.send(DEVICE, 'needs_you', 'x')).toBe('retry');
    fail = new ExpoRejected('DeviceNotRegistered');
    expect(await push.send(DEVICE, 'needs_you', 'x')).toBe('sent');
    expect(await push.send(DEVICE, 'needs_you', 'x')).toBe('duplicate');
  });

  it('sends nothing for a locked host, and caps how many phones it keeps', async () => {
    for (let i = 0; i < CLOUD_PUSH_PHONES; i++) expect(register(i)).toBeNull();
    expect(register(99)).toBe('too many phones');
    locked = true;
    expect(await push.send(DEVICE, 'needs_you', 'y')).toBe('nobody');
    expect(sent).toEqual([]);
  });

  it('lets a held host ask only for its waiting sentence, and a locked or stopped one for nothing', () => {
    const states: HostState[] = ['booting', 'hold', 'serving', 'draining', 'stopped', 'locked'];
    expect(states.filter((s) => pushAllowed(s, 'waiting'))).toEqual(['hold']);
    expect(states.filter((s) => pushAllowed(s, 'needs_you'))).toEqual(['serving', 'draining']);
    // Pushing is not an admitted operation: what hold admits from outside is unchanged.
    expect(ADMISSION_KINDS.filter((k) => admission('hold', k).allow)).toEqual(['handshake', 'pairing', 'sync', 'attest', 'audit']);
  });
});
