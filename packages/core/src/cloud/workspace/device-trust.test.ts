import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { bootstrapKeyPair, generateSigningKeyPair } from '../keys.js';
import { signLogEntry, signOwnerBound, type LogEntry } from '../revocation-log.js';
import { deviceEntries, DeviceTrust } from './device-trust.js';

const HOST = generateSigningKeyPair().publicKey;
const SECRET = 'owner-secret-for-tests';
const bootstrap = [bootstrapKeyPair(SECRET).publicKey];

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));
const trust = () => {
  const dir = mkdtempSync(join(tmpdir(), 'device-trust-'));
  dirs.push(dir);
  return new DeviceTrust(dir, HOST);
};

const owner = () => {
  const keys = generateSigningKeyPair();
  const bound = signOwnerBound({ ownerSecretKey: keys.secretKey, ownerSecret: SECRET, host: HOST, counter: 1, time: 1 });
  const add = (client: string, counter: number): LogEntry => signLogEntry(keys.secretKey, { host: HOST, counter, kind: 'add-client', target: { client, label: 'Phone' }, time: counter });
  return { keys, bound, add };
};

describe('the devices a workspace knows only grow (F2)', () => {
  it('takes one owner entry: a second neither empties the list nor, sent again, takes over', () => {
    const t = trust();
    const first = owner();
    const phone = generateSigningKeyPair().publicKey;
    t.merge(bootstrap, [first.bound, first.add(phone, 2)]);
    const second = owner();

    for (const entries of [[second.bound], [second.bound], [first.bound, second.bound], [second.bound, second.add(phone, 2)]]) {
      t.merge(bootstrap, entries);
      expect(t.state().owner).toBe(first.keys.publicKey);
      expect(t.state().enrolled.sort()).toEqual([first.keys.publicKey, phone].sort());
    }
  });

  it('takes neither of two owner entries that arrive together', () => {
    const t = trust();
    const [a, b] = [owner(), owner()];
    t.merge(bootstrap, [a.bound, b.bound]);
    expect(t.state().enrolled).toEqual([]);
    t.merge(bootstrap, [a.bound]);
    expect(t.state().owner).toBe(a.keys.publicKey);
  });

  it('is sent committed owner entries only', () => {
    const [mine, leftover] = [owner(), owner()];
    const phone = generateSigningKeyPair().publicKey;
    const sent = deviceEntries([leftover.bound, mine.bound, mine.add(phone, 2)], new Set([mine.bound.id]));
    expect(sent.map((e) => e.id)).toEqual([mine.bound.id, mine.add(phone, 2).id]);
    const t = trust();
    t.merge(bootstrap, sent);
    expect(t.state().owner).toBe(mine.keys.publicKey);
  });

  it('keeps what it has when a later copy leaves entries out', () => {
    const t = trust();
    const me = owner();
    const phone = generateSigningKeyPair().publicKey;
    t.merge(bootstrap, [me.bound, me.add(phone, 2)]);
    t.merge(bootstrap, []);
    t.merge([], [me.bound]);
    expect(t.state().enrolled).toContain(phone);
  });
});
