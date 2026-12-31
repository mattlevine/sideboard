import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { nextAuditEntry, type AuditEntry } from './audit-log.js';
import { cloudRecords } from './cli/records.js';
import { continueAudit } from './client/audit-pull.js';
import { emptyClientState, type CloudClientState } from './client/client-state.js';
import { bootstrapKeyPair, generateOwnerSecret, generateSigningKeyPair, pairingCode } from './keys.js';
import { MacClientStore, updateMacCloudState, type MacCloudState } from './mac-state.js';
import { signLogEntry, signOwnerBound } from './revocation-log.js';
import { startCloudStack, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';

const NOW = Date.parse('2026-12-30T12:00:00Z');
const HOUR = 3_600_000;
const HOST = generateSigningKeyPair().publicKey;
const dirs: string[] = [];
let stack: CloudStack | null = null;

afterEach(async () => {
  await stack?.close();
  stack = null;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cloud-records-'));
  dirs.push(dir);
  return dir;
}

function chain(n: number, data: (i: number) => AuditEntry['data'] = () => ({})): AuditEntry[] {
  const out: AuditEntry[] = [];
  for (let i = 1; i <= n; i++) out.push(nextAuditEntry(out.at(-1) ?? null, 'machine-started', data(i), NOW - (n - i) * 1000));
  return out;
}

const tip = (copy: AuditEntry[]) => ({ seq: copy.at(-1)!.seq, hash: copy.at(-1)!.hash });

/** A state folder of a Mac whose cloud host is `HOST`, where the copy came from. */
function write(client: Partial<CloudClientState>, rest: Partial<Omit<MacCloudState, 'client'>> = {}): string {
  const dir = temp();
  const { device: _device, ...base } = emptyClientState();
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ v: 1, ...rest, client: { ...base, pinnedHostKey: HOST, auditHost: HOST, ...client } }));
  return dir;
}

/** Every file under `dir`, with its content's hash and modification time. */
function tree(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .map((e) => {
      const path = join(e.parentPath, e.name);
      return `${path} ${statSync(path).mtimeMs} ${e.isFile() ? createHash('sha256').update(readFileSync(path)).digest('hex') : 'dir'}`;
    })
    .sort();
}

describe('cloud records', () => {
  it('lists what a real sync left on this Mac, with when it was synced', async () => {
    stack = await startCloudStack();
    const dir = temp();
    const { mac } = await approveAsOwner(stack);
    await addPhone(stack, mac, 'My phone');
    await mac.continueAudit();
    const store = new MacClientStore(dir);
    store.save(mac.state);
    updateMacCloudState((s) => {
      s.relay = { deviceId: stack!.deviceId, relayUrl: stack!.relayUrl, origin: stack!.origin };
      s.execKey = stack!.execKey();
      s.ownerBound = { entryId: mac.state.log.find((e) => e.kind === 'owner-bound')!.id, relayAckAt: Date.now() };
    }, dir);

    const records = cloudRecords({ dir });
    expect([records.status, records.chain.verified, records.chain.problem]).toEqual(['current', true, null]);
    expect(Date.now() - Date.parse(records.copy.lastSyncedAt!)).toBeLessThan(60_000);
    expect(records.entries.length).toBe(mac.state.audit.length);
    expect(records.copy.newestSeq).toBe(records.entries.at(-1)!.seq);
    const host = pairingCode(stack.execKey());
    expect(records.copy.host).toBe(host);
    expect(records.hosts).toEqual([expect.objectContaining({ id: host, current: true, relayDeviceId: stack.deviceId, relayOrigin: stack.origin, state: 'known', locked: false })]);
    expect(records.devices.map((d) => [d.label, d.owner, d.thisMac, d.host])).toEqual(
      expect.arrayContaining([['Owner', true, true, host], ['My phone', false, false, host]]),
    );
    // A device in an entry is named by the id `devices` uses for it.
    const ids = new Set(records.devices.map((d) => d.id));
    expect(records.entries.filter((e) => e.event === 'client-session').every((e) => ids.has(e.data.client as string))).toBe(true);

    const after = cloudRecords({ dir, since: records.entries[2]!.seq });
    expect(after.entries).toEqual(records.entries.slice(3));
  }, 30_000);

  it('keeps every secret in the state folder out of the output', () => {
    // One canary per place; the vendor-shaped ones sit in fields that are shown.
    const c = (where: string) => `CANARY-${where}`;
    const tokens = ['sk-ant-api03-CANARYaaaa', 'ghp_CANARYbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'fm2_CANARYcccc', 'eyJCANARYdddd.eyJ.sig', 'sbp_CANARYeeee'];
    const audit = chain(1, () => ({
      id: tokens[0]!,
      name: tokens[1]!,
      names: ['API_KEY', tokens[2]!],
      reason: tokens[3]!,
      client: tokens[4]!,
      version: 3,
      error: c('error'),
      why: c('why'),
      token: c('token'),
      path: `/x?access_token=${c('path')}`,
      workspace: 'ws-1',
    }));
    const dir = write(
      {
        audit,
        auditTip: tip(audit),
        auditSyncedAt: NOW,
        auditBreak: null,
        localAudit: [{ time: NOW, event: 'x', data: { v: c('localAudit') } }],
        cards: [{ askId: 'a', kind: 'k', boot: null, fields: { v: c('cards') }, seq: 1, resolvedBy: null }],
        rows: { w: { title: c('rows') } } as never,
        cursor: { gen: c('cursor'), seq: 1, hash: c('cursorHash') },
      },
      {
        name: c('name'),
        ownerSecret: c('ownerSecret'),
        stack: { flyToken: { id: c('flyTokenId'), token: c('flyToken') }, sprites: { token: c('spritesToken') } },
        relay: { deviceId: 'dev-1', relayUrl: `wss://u:${c('relayUrl')}@relay.example/x`, origin: `https://user:${c('origin')}@relay.example/${c('originPath')}` },
      },
    );
    writeFileSync(join(dir, 'client-key.json'), JSON.stringify({ secretKey: c('deviceSecretKey') }));
    writeFileSync(join(dir, 'outbox.json'), JSON.stringify({ ops: [{ v: c('outbox') }] }));
    writeFileSync(join(dir, 'stack.toml'), `# ${c('tomlComment')}\nschema = 1\nname = "mine"\nrelease = "0.1.403"\n[fly]\norg = "o"\n`);

    const records = cloudRecords({ dir, now: NOW });
    const out = JSON.stringify(records);
    expect(out).not.toContain('CANARY');
    expect(records.status).toBe('current');
    expect(records.entries[0]!.data).toEqual({ version: 3, workspace: 'ws-1' });
    expect(records.entries[0]!.withheld).toBe(9);
    expect(records.hosts).toEqual([expect.objectContaining({ id: pairingCode(HOST), relayOrigin: 'https://relay.example' })]);
    expect(records.stack).toMatchObject({ name: 'mine', flyOrg: 'o' });
  });

  it('writes nothing and makes no request', () => {
    const audit = chain(3);
    const dir = write({ audit, auditTip: tip(audit), auditSyncedAt: NOW });
    const before = tree(dir);
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network here'));
    expect(cloudRecords({ dir, now: NOW }).status).toBe('current');
    expect(tree(dir)).toEqual(before);
    expect(fetch).not.toHaveBeenCalled();
    fetch.mockRestore();
  });

  it('creates no folder where there is none', () => {
    const dir = join(temp(), 'cloud');
    expect(cloudRecords({ dir })).toMatchObject({ status: 'missing', message: 'This Mac holds nothing about a cloud.', entries: [], chain: { verified: false } });
    expect(() => statSync(dir)).toThrow();
  });

  it('says the copy is missing or old, never an empty success', () => {
    expect(cloudRecords({ dir: write({}) })).toMatchObject({ status: 'missing', chain: { verified: false } });
    const audit = chain(2);
    const old = write({ audit, auditTip: tip(audit), auditSyncedAt: NOW - 30 * HOUR });
    expect(cloudRecords({ dir: old, now: NOW })).toMatchObject({ status: 'stale', message: expect.stringContaining('30 hours ago'), chain: { verified: true } });
    expect(cloudRecords({ dir: old, now: NOW, maxAgeMs: 48 * HOUR }).status).toBe('current');
    const unrecorded = write({ audit, auditTip: tip(audit) });
    expect(cloudRecords({ dir: unrecorded, now: NOW })).toMatchObject({ status: 'stale', copy: { lastSyncedAt: null } });
  });

  it('says when the copy does not verify, and lists only what does', () => {
    const audit = chain(4);
    const changed = structuredClone(audit);
    changed[2]!.data = { added: 1 };
    const seqs = (dir: string) => cloudRecords({ dir, now: NOW }).entries.map((e) => e.seq);
    const state = { auditTip: tip(audit), auditSyncedAt: NOW };

    const edited = write({ ...state, audit: changed });
    expect(cloudRecords({ dir: edited, now: NOW })).toMatchObject({ status: 'not-verified', chain: { verified: false, at: 3 } });
    expect(seqs(edited)).toEqual([1, 2]);
    for (const copy of [audit.slice(0, 3), [audit[0]!, ...audit.slice(2)], []]) {
      expect(cloudRecords({ dir: write({ ...state, audit: copy }), now: NOW })).toMatchObject({ status: 'not-verified', chain: { verified: false } });
    }

    // A break the sync found against the cloud host: the copy itself still holds, and is not current.
    const brk = write({ ...state, audit, auditBreak: { reason: 'shorter', at: 3, clientHead: tip(audit), hostHead: null, time: NOW } });
    expect(cloudRecords({ dir: brk, now: NOW })).toMatchObject({ status: 'not-verified', chain: { verified: false, at: 3, problem: 'The cloud host’s history is shorter than this Mac’s copy.' } });
    expect(seqs(brk)).toEqual([1, 2, 3, 4]);
  });

  it('verifies across entries the cloud host no longer had, and reports the gap', () => {
    const audit = chain(6);
    const dir = write({ audit: [audit[0]!, ...audit.slice(3)], auditTip: tip(audit), auditSyncedAt: NOW, auditGaps: [{ fromSeq: 2, toSeq: 3 }] });
    const records = cloudRecords({ dir, now: NOW });
    expect([records.status, records.chain.gaps, records.entries.map((e) => e.seq)]).toEqual(['current', [{ fromSeq: 2, toSeq: 3 }], [1, 4, 5, 6]]);
  });

  it('shows nothing from a position that is not a whole number', () => {
    const audit = chain(2);
    const secret = 'ghp_CANARYffffffffffffffffffffffffffffffff';
    const ok = { audit, auditTip: tip(audit), auditSyncedAt: NOW };
    const bad: Partial<CloudClientState>[] = [
      { ...ok, auditTip: { seq: secret as never, hash: audit[1]!.hash } },
      { ...ok, auditRoot: { seq: secret as never, hash: audit[1]!.hash } },
      { ...ok, auditGaps: [{ fromSeq: secret as never, toSeq: secret as never }] },
      { ...ok, auditBreak: { reason: secret as never, at: secret as never, clientHead: null, hostHead: null, time: NOW } },
      { ...ok, auditEvidence: [{ host: secret, at: secret as never, root: null, copy: secret as never, gaps: [], brk: {} as never, ack: secret }] },
      { ...ok, auditHost: secret, auditSyncedAt: secret as never },
    ];
    for (const [i, client] of bad.entries()) {
      const records = cloudRecords({ dir: write(client), now: NOW });
      expect(JSON.stringify(records), `case ${i}`).not.toContain('CANARY');
      if (i < 4) expect([records.status, records.chain.verified], `case ${i}`).toEqual(['not-verified', false]);
    }
  });

  it('reads a copy that is one gap, with no entries, as missing and keeps the gap', () => {
    const dir = write({ audit: [], auditGaps: [{ fromSeq: 1, toSeq: 9 }], auditTip: { seq: 9, hash: 'not a hash' }, auditSyncedAt: NOW });
    expect(cloudRecords({ dir, now: NOW })).toMatchObject({
      status: 'missing',
      message: expect.stringContaining('chain.gaps'),
      copy: { newestSeq: null },
      chain: { verified: false, gaps: [{ fromSeq: 1, toSeq: 9 }] },
      entries: [],
    });
  });

  it('does not give a replacement cloud host the earlier one’s copy or its sync time', () => {
    const audit = chain(3);
    const copy = { audit, auditTip: tip(audit), auditSyncedAt: NOW, auditHost: HOST };
    const next = generateSigningKeyPair().publicKey;
    // Destroyed and deployed again: the pin is cleared, and `deploy` has read the new host's key.
    const replaced = write({ ...copy, pinnedHostKey: null }, { execKey: next, relay: { deviceId: 'd2', relayUrl: 'wss://relay.example', origin: 'https://relay.example' } });
    expect(cloudRecords({ dir: replaced, now: NOW })).toMatchObject({
      status: 'missing',
      message: expect.stringContaining('no copy from the current cloud host'),
      copy: { host: pairingCode(HOST), lastSyncedAt: null, ageSeconds: null },
    });
    // Destroyed only: there is no cloud host to be current with.
    const gone = write({ ...copy, pinnedHostKey: null });
    expect(cloudRecords({ dir: gone, now: NOW })).toMatchObject({ status: 'stale', message: expect.stringContaining('No cloud host is set up'), copy: { host: pairingCode(HOST) } });
  });

  it('drops the sync time when a copy starts coming from another cloud host', async () => {
    const next = generateSigningKeyPair().publicKey;
    const [entry] = chain(1);
    const state: CloudClientState = { ...emptyClientState(), auditHost: HOST, auditSyncedAt: NOW };
    const replies = [{ type: 'audit-page', entries: [entry], more: true }];
    const client = { state, hostKey: next, boot: 'b', device: generateSigningKeyPair(), now: () => NOW, save: () => {}, note: () => {} };
    // The pull stops after its first page.
    await expect(continueAudit({ ...client, request: async () => replies.shift() ?? Promise.reject(new Error('gone')) } as never)).rejects.toThrow('gone');
    expect([state.auditHost, state.auditSyncedAt]).toEqual([next, undefined]);
  });

  it('keeps an earlier cloud host’s devices after a new approval, without claiming their standing', () => {
    const old = generateSigningKeyPair().publicKey;
    const mac = generateSigningKeyPair();
    const phone = generateSigningKeyPair();
    const secrets = [generateOwnerSecret(), generateOwnerSecret()];
    const bound = [old, HOST].map((host, i) => signOwnerBound({ ownerSecretKey: mac.secretKey, ownerSecret: secrets[i]!, host, counter: i * 10 + 1, time: NOW }));
    const added = signLogEntry(mac.secretKey, { host: old, counter: 2, kind: 'add-client', target: { client: phone.publicKey, label: 'Old phone' }, time: NOW });
    const locked = signLogEntry(mac.secretKey, { host: old, counter: 3, kind: 'lock', target: {}, time: NOW });
    const log = [...bound, added, locked];
    const read = (secret: string, pinned: string) => cloudRecords({ dir: write({ log, pinnedHostKey: pinned, bootstrapKey: bootstrapKeyPair(secret).publicKey }), now: NOW });
    const of = (records: ReturnType<typeof cloudRecords>, key: string) => ({
      host: records.hosts.find((h) => h.id === pairingCode(key)),
      devices: records.devices.filter((d) => d.host === pairingCode(key)).map((d) => [d.id, d.label, d.owner, d.removed]).sort(),
    });

    const before = of(read(secrets[0]!, old), old);
    expect(before.host).toMatchObject({ state: 'known', locked: true });

    const after = of(read(secrets[1]!, HOST), old);
    expect(after.host).toMatchObject({ state: 'unavailable', locked: null });
    expect(after.devices).toEqual([[pairingCode(mac.publicKey), '', null, null], [pairingCode(phone.publicKey), 'Old phone', null, null]].sort());
    expect(of(read(secrets[1]!, HOST), HOST).host).toMatchObject({ state: 'known', locked: false });
  });

  it('gives as approvedAt when the approval finished, not when the relay first had it', () => {
    const relayOnly = { ownerBound: { entryId: 'e', relayAckAt: NOW - HOUR } };
    expect(cloudRecords({ dir: write({}, relayOnly) }).hosts[0]!.approvedAt).toBeNull();
    expect(cloudRecords({ dir: write({}, { ...relayOnly, approvedAt: NOW }) }).hosts[0]!.approvedAt).toBe(new Date(NOW).toISOString());
  });

  it('does not repeat an unreadable state file in its answer', () => {
    const dir = temp();
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'state.json'), 'ghp_CANARY not json');
    writeFileSync(join(dir, 'stack.toml'), 'name = CANARY');
    const records = cloudRecords({ dir });
    expect(records.status).toBe('unreadable');
    expect(JSON.stringify(records)).not.toContain('CANARY');
  });
});
