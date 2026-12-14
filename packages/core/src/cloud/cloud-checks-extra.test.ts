import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approveCloudHost, pushSecrets, resumeSession } from './client/client-flows.js';
import { MemoryClientStore } from './client/client-state.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { MitmRelay } from './testing/mitm-relay.js';

/**
 * S1 checks the reviews found overstated, now covered end to end: the
 * production client against a real host and relay, with a MITM where the
 * check needs the relay to misbehave.
 */

function grepTree(dir: string, needle: string): string[] {
  const hits: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) hits.push(...grepTree(path, needle));
    else if (readFileSync(path).includes(needle)) hits.push(path);
  }
  return hits;
}

function item(id: string, value = canary()) {
  return { id, project: '/repo', name: id, kind: 'env' as const, version: 1, value, cloudOnly: true };
}

describe('S1 checks, corrected coverage', () => {
  let stack: CloudStack;
  let mitm: MitmRelay | null = null;
  afterEach(async () => {
    await mitm?.close();
    mitm = null;
    await stack?.close();
  });

  it('keeps a pushed canary out of the relay’s traffic, logs, database and the Mac (check 4)', async () => {
    stack = await startCloudStack();
    mitm = new MitmRelay(stack.relayUrl);
    await mitm.start();
    const secret = canary();
    const { mac, result } = await approveAsOwner(stack, [item('K', secret)], mitm.url);
    expect(result.ok).toBe(true);
    expect(stack.host.store.vault().items.map((i) => i.value)).toEqual([secret]);
    // Everything the relay carried (the MITM's capture), logged, and stored.
    expect(mitm.capture.length).toBeGreaterThan(5);
    expect(mitm.captureText()).not.toContain(secret);
    expect(stack.relayLog.join('\n')).not.toContain(secret);
    expect(grepTree(join(stack.dir, 'relay'), secret)).toEqual([]);
    expect(JSON.stringify(mac.state)).not.toContain(secret);
    expect(grepTree(stack.dataDir, secret)).toEqual([]);
  });

  it('a restored host binds from the Mac’s host-signed evidence when the relay withholds its copy (check 19, host half)', async () => {
    stack = await startCloudStack();
    const preApproval = stack.snapshot();
    const { mac } = await approveAsOwner(stack);
    expect(mac.state.ownerFinal?.kind).toBe('owner-final');
    mac.close();
    // The relay hides the committed owner-bound from the restored host.
    mitm = new MitmRelay(stack.relayUrl);
    await mitm.start();
    mitm.rules = [({ dir, msg, conn }) => {
      if (dir === 'down' && msg.type === 'cloud_log') {
        conn.send('down', JSON.stringify({ ...msg, entries: (msg.entries as { kind: string }[]).filter((e) => e.kind !== 'owner-bound'), ledger: null }));
        return 'drop';
      }
    }];
    stack.restore(preApproval);
    await stack.startHost({ relayUrl: mitm.url });
    await until(() => stack.host.relayMerged, 5000, 'merged');
    expect(stack.host.binding).not.toBe('bound');
    // The Mac connects: its log and the host's own signed owner-final bind the host first.
    await resumeSession(mac).catch(() => undefined);
    expect(stack.host.binding).toBe('bound');
    const second = stack.client({ mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey(), via: mitm.url });
    await second.connect();
    await expect(second.openSession()).rejects.toThrow('owner_bound');
  });

  it('holds with a stale relay copy and no client, then applies the client’s newer revoke when it attests (check 20)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, [item('K'), item('J')]);
    // A revoke that reaches only the Mac's log (the relay and host never got it).
    const revoke = mac.sign('revoke-secret', { secret: 'K', version: 1 });
    mac.state.outbox = mac.state.outbox.filter((e) => e.id !== revoke.id);
    mac.close();
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'merged');
    await new Promise((r) => setTimeout(r, 300));
    expect(stack.host.hold).toBe(true);
    expect(stack.host.store.vault().items.map((i) => i.id).sort()).toEqual(['J', 'K']);
    await resumeSession(mac);
    expect(stack.host.hold).toBe(false);
    expect(stack.host.store.vault().items.map((i) => i.id)).toEqual(['J']);
  });

  it('survives a lost relay acknowledgement of owner-bound and recovers the original owner after a provisional restore (check 22, host half)', async () => {
    stack = await startCloudStack();
    mitm = new MitmRelay(stack.relayUrl);
    await mitm.start();
    let dropAcks = true;
    mitm.rules = [({ dir, msg }) => (dir === 'down' && msg.type === 'cloud_log_ack' && dropAcks ? 'drop' : undefined)];
    const mac = stack.client({ mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey(), via: mitm.url });
    await mac.connect();
    await mac.openSession();
    const lost = await approveCloudHost(mac, { ownerSecret: stack.ownerSecret, items: [], onCommitted: () => {} });
    expect(lost).toMatchObject({ ok: false, reason: 'relay' });
    // The relay did store it: the retry sends the same entry and completes.
    const window = stack.snapshot();
    dropAcks = false;
    const retry = await approveCloudHost(mac, { ownerSecret: stack.ownerSecret, items: [item('A')], onCommitted: () => {} });
    expect(retry.ok).toBe(true);
    expect(mac.state.log.filter((e) => e.kind === 'owner-bound')).toHaveLength(1);
    expect(stack.host.state.owner).toBe(mac.device.publicKey);
    // Restore to the provisional window: the original Mac brings the host back to itself.
    stack.restore(window);
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'merged');
    expect(stack.host.binding).toBe('bound');
    mac.close();
    await resumeSession(mac);
    expect(stack.host.state.owner).toBe(mac.device.publicKey);
    expect(stack.host.hold).toBe(false);
    await expect(pushSecrets(mac, [item('B')])).resolves.toMatchObject({ stored: ['B'] });
  });

  it('a phone added through the Mac carries the anchor and attests a restarted host (check 21 support)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    await phone.attest();
    expect(phone.state.bootstrapKey).toBe(mac.state.bootstrapKey);
    const auto = stack.client({ store: new MemoryClientStore(phone.state), credentials: { sessionTokens: [stack.phoneSession] }, autoResume: true });
    phone.close();
    mac.close();
    await auto.connect();
    await stack.startHost();
    await until(() => !stack.host.hold, 8000, 'phone attested after restart');
  }, 15_000);
});
