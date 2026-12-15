import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approveCloudHost, pushSecrets, removeClient } from './client/client-flows.js';
import { setRemoteCloudBootstrap } from '../relay/cloud-http.js';
import { MemoryClientStore } from './client/client-state.js';
import { auditBreakIndex, parseAuditJsonl } from './audit-log.js';
import { bootstrapKeyPair, generateOwnerSecret, generateSigningKeyPair } from './keys.js';
import { computeLogState, logHash, signLogEntry } from './revocation-log.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';

function events(stack: CloudStack, event: string) {
  return stack.host.store.audit().filter((e) => e.event === event);
}

function item(id: string, value = canary()) {
  return { id, project: '/repo', name: id, kind: 'env' as const, version: 1, value, cloudOnly: true };
}

describe('S1 checks on the client list', () => {
  let stack: CloudStack;
  afterEach(async () => {
    await stack?.close();
  });

  it('takes the first approval only from the deploying Mac, and re-pair replaces the secret (check 7)', async () => {
    stack = await startCloudStack();
    // A phone has neither the secret nor a Fly login.
    const phone = stack.client({ mode: 'owner', execKey: stack.execKey(), credentials: { sessionTokens: [stack.phoneSession] } });
    await phone.connect();
    await expect(phone.openSession()).rejects.toThrow('owner proof rejected');
    const enrolledPhone = stack.client({ store: new MemoryClientStore({ pinnedHostKey: stack.execKey() }), credentials: { sessionTokens: [stack.phoneSession] } });
    await enrolledPhone.connect();
    await expect(enrolledPhone.openSession()).rejects.toThrow('waiting for approval');
    // A second Mac without the secret.
    const secondMacSecret = generateOwnerSecret();
    const second = stack.client({ mode: 'owner', ownerSecret: secondMacSecret, execKey: stack.execKey() });
    await second.connect();
    await expect(second.openSession()).rejects.toThrow('owner proof rejected');
    expect(stack.host.binding).toBe('fresh');
    expect(events(stack, 'handshake-refused').map((e) => e.data.reason)).toEqual([
      'owner proof rejected',
      'waiting for approval',
      'owner proof rejected',
    ]);
    // `deploy --re-pair` on the second Mac sets a new secret, moves the relay's anchor, and restarts the host.
    await setRemoteCloudBootstrap({ accountToken: stack.macToken, origin: stack.origin, deviceId: stack.deviceId, bootstrapKey: bootstrapKeyPair(secondMacSecret).publicKey });
    await stack.startHost({ ownerSecret: secondMacSecret });
    await until(() => stack.host.relayMerged, 5000, 'host back');
    const oldSecret = stack.client({ mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey() });
    await oldSecret.connect();
    await expect(oldSecret.openSession()).rejects.toThrow('owner proof rejected');
    const repaired = stack.client({ mode: 'owner', ownerSecret: secondMacSecret, execKey: stack.execKey() });
    await repaired.connect();
    await repaired.openSession();
    const result = await approveCloudHost(repaired, { ownerSecret: secondMacSecret, items: [], onCommitted: () => {} });
    expect(result.ok).toBe(true);
    expect(stack.host.state.owner).toBe(repaired.device.publicKey);
  });

  it('shows a break when the host edits a middle audit entry; the Mac keeps the original (check 12)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, [item('A'), item('B')]);
    await mac.continueAudit();
    const original = mac.state.audit.map((e) => ({ ...e }));
    const file = join(stack.dataDir, 'audit.jsonl');
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    const mid = Math.floor(lines.length / 2);
    const edited = JSON.parse(lines[mid]!) as { data: Record<string, unknown> };
    edited.data = { ...edited.data, tampered: true };
    lines[mid] = JSON.stringify(edited);
    writeFileSync(file, `${lines.join('\n')}\n`);
    expect(auditBreakIndex(parseAuditJsonl(readFileSync(file, 'utf8')))).toBe(mid);
    const pulled = await mac.continueAudit();
    expect(pulled.ok).toBe(false);
    expect(mac.state.auditBreak).toMatchObject({ reason: 'corrupt', at: mid + 1, seqs: [mid + 1] });
    expect(mac.state.audit).toEqual(original);
  });

  it('refuses a forgotten phone, cuts its live session within 2 s, and an older log cannot bring it back (check 13) (check 16) (check 17)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    await mac.sync();
    const olderCopy = [...mac.state.log];
    const closedAt: number[] = [];
    const started = Date.now();
    const watch = new Promise<void>((resolve) => {
      const timer = setInterval(() => {
        if (!phone.role) {
          closedAt.push(Date.now() - started);
          clearInterval(timer);
          resolve();
        }
      }, 5);
    });
    await removeClient(mac, phone.device.publicKey);
    await watch;
    expect(closedAt[0]).toBeLessThan(2000);
    expect(events(stack, 'session-closed').some((e) => e.data.reason === 'removed')).toBe(true);
    // Its next operation: a new handshake is refused.
    await expect(phone.openSession()).rejects.toThrow('not enrolled');
    // Re-sending an older copy (without the remove-client) changes nothing.
    const before = logHash(stack.host.logEntries);
    mac.state.log = olderCopy;
    await mac.sync();
    expect(logHash(stack.host.logEntries)).toBe(before);
    expect(stack.host.state.enrolled).not.toContain(phone.device.publicKey);
    await expect(phone.openSession()).rejects.toThrow('not enrolled');
  });

  it('merges concurrent offline changes from the Mac and a phone, in either order (check 21)', async () => {
    for (const order of ['mac-first', 'phone-first'] as const) {
      stack = await startCloudStack();
      const { mac } = await approveAsOwner(stack, [item('K')]);
      const phoneA = await addPhone(stack, mac, 'A');
      await phoneA.attest();
      const phoneB = stack.client({ store: new MemoryClientStore({ pinnedHostKey: stack.execKey() }), credentials: { sessionTokens: [stack.phoneSession] } });
      // Both offline: entries are signed and kept, nothing is sent.
      mac.close();
      phoneA.close();
      const addB = mac.sign('add-client', { client: phoneB.device.publicKey, label: 'B' });
      const revokeK = phoneA.sign('revoke-secret', { secret: 'K', version: 1 });
      const mine = phoneA.state.log.filter((e) => e.device === phoneA.device.publicKey);
      const leaveA = phoneA.sign('remove-client', { client: phoneA.device.publicKey, upTo: phoneA.state.counter, ids: mine.map((e) => e.id) });
      const reconnect = async (c: typeof mac) => {
        await c.connect();
        await c.flushOutbox();
        try {
          await c.openSession();
          await c.sync();
        } catch {
          // A removes itself: its session is refused, the relay copy still carries its entries.
        }
      };
      if (order === 'mac-first') {
        await reconnect(mac);
        await reconnect(phoneA);
      } else {
        await reconnect(phoneA);
        await reconnect(mac);
      }
      await phoneB.connect();
      await phoneB.openSession();
      await phoneB.sync();
      await mac.sync();
      const ids = [addB.id, revokeK.id, leaveA.id];
      const relayLog = stack.relay && (await fetchRelayLog(stack));
      for (const holder of [mac.state.log, phoneB.state.log, stack.host.logEntries, relayLog]) {
        expect(holder.map((e) => e.id)).toEqual(expect.arrayContaining(ids));
      }
      const state = stack.host.state;
      expect(state.revoked).toContain('K@1');
      expect(stack.host.store.vault().items.map((i) => i.id)).not.toContain('K');
      expect(state.enrolled).toContain(phoneB.device.publicKey);
      expect(state.enrolled).not.toContain(phoneA.device.publicKey);
      await stack.close();
    }
    stack = undefined as unknown as CloudStack;
  });

  it("rejects a removed phone's new entries; its earlier revocation stays (check 24)", async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, [item('K'), item('J')]);
    const phoneA = await addPhone(stack, mac, 'A');
    await phoneA.attest();
    const revokeK = phoneA.sign('revoke-secret', { secret: 'K', version: 1 });
    await phoneA.flushOutbox();
    await phoneA.sync();
    await mac.sync();
    const removal = await removeClient(mac, phoneA.device.publicKey);
    expect((removal.target as { ids: string[] }).ids).toContain(revokeK.id);
    // Phone A, removed, signs three new entries (counters above n).
    const stolen = phoneA.device.secretKey;
    const host = stack.execKey();
    const late = [
      signLogEntry(stolen, { host, counter: 10, kind: 'revoke-secret', target: { secret: 'J', version: 1 }, time: Date.now() }),
      signLogEntry(stolen, { host, counter: 11, kind: 'lock', target: {}, time: Date.now() }),
      signLogEntry(stolen, { host, counter: 12, kind: 'add-client', target: { client: generateSigningKeyPair().publicKey, label: 'x' }, time: Date.now() }),
    ];
    // Delivered by any path: here the owner's sync carries them to the host.
    mac.mergeLog(late);
    await mac.sync();
    const rejected = events(stack, 'entry-rejected').filter((e) => late.some((l) => l.id === e.data.id));
    expect(rejected.map((e) => e.data.reason)).toEqual(['device removed', 'device removed', 'device removed']);
    expect(stack.host.state.revoked).toEqual(['K@1']);
    expect(stack.host.locked).toBe(false);
    expect(stack.host.store.vault().items.map((i) => i.id)).toEqual(['J']);
    expect(computeLogState(stack.host.logEntries, { host, bootstrapKeys: new Set([bootstrapKeyPair(stack.ownerSecret).publicKey]) }).enrolled).toHaveLength(1);
    await pushSecrets(mac, [item('L')]);
  });
});

async function fetchRelayLog(stack: CloudStack) {
  const { RelayCloudStore } = await import('../relay/cloud-store.js');
  const store = new RelayCloudStore(stack.accountsPath);
  try {
    return store.readLog(stack.deviceId);
  } finally {
    store.close();
  }
}
