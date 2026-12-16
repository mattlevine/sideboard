import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approveCloudHost, lockCloud, pushSecrets, resumeSession, revokeSecret } from './client/client-flows.js';
import { lockResultText, MemoryClientStore, revokeState } from './client/client-state.js';
import { verifyHostStatement } from './statements.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';

function events(stack: CloudStack, event: string) {
  return stack.host.store.audit().filter((e) => e.event === event);
}

function item(id: string, value = canary()) {
  return { id, project: '/repo', name: id, kind: 'env' as const, version: 1, value, cloudOnly: true };
}

function grepTree(dir: string, needle: string): string[] {
  const hits: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) hits.push(...grepTree(path, needle));
    else if (readFileSync(path).includes(needle)) hits.push(path);
  }
  return hits;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('S1 checks: hold, crashes, revoke states', () => {
  let stack: CloudStack;
  afterEach(async () => {
    await stack?.close();
  });

  it('keeps the identity private key on the host, encrypted (check 5, host half)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, [item('A')]);
    const phone = await addPhone(stack, mac);
    await phone.attest();
    const secretKey = stack.host.identity.secretKey;
    expect(grepTree(stack.dataDir, secretKey)).toEqual([]);
    expect(grepTree(join(stack.dir, 'relay'), secretKey)).toEqual([]);
    expect(JSON.stringify([mac.state, phone.state])).not.toContain(secretKey);
    expect(readFileSync(join(stack.dataDir, 'audit.jsonl'), 'utf8')).not.toContain(secretKey);
  });

  it('holds after every boot until an enrolled client attests (check 20)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, [item('A')]);
    mac.close();
    // Reboot with the relay reachable (its copy only) and no client: hold.
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'merged');
    await sleep(300);
    expect(stack.host.hold).toBe(true);
    // Reboot with the relay unreachable and no client: hold.
    await stack.startHost({ relayUrl: 'ws://127.0.0.1:9/remote' });
    await sleep(300);
    expect(stack.host.hold).toBe(true);
    expect(stack.host.relayMerged).toBe(false);
    // Back on the relay; a client opens a session but has not attested yet: no push.
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'merged');
    const again = stack.client({ store: new MemoryClientStore(mac.state) });
    await again.connect();
    await again.openSession();
    // Refused in hold: the push stays queued (§18.3), and nothing reaches the vault.
    const held = await pushSecrets(again, [item('B')]);
    expect(held).toMatchObject({ stored: [], reason: 'held' });
    expect(stack.host.store.vault().items.map((i) => i.id)).not.toContain('B');
    // Resuming attests on its own; the host leaves hold, and the queued push is delivered once.
    await resumeSession(again);
    expect(stack.host.hold).toBe(false);
    expect(again.state.opsDone.find((d) => d.opId === held.queued)?.view).toBe('applied');
    expect(events(stack, 'secret-pushed').filter((e) => e.data.id === 'B')).toHaveLength(1);
    expect(events(stack, 'attested').length).toBeGreaterThanOrEqual(2);
  });

  it('keeps the bootstrap secret refused after the commit, even after a restore (check 19, host half)', async () => {
    stack = await startCloudStack();
    const preApproval = stack.snapshot();
    // The CLI dies after the commit and before `fly secrets unset`: the host still has the secret.
    await approveAsOwner(stack);
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'merged');
    const retry = stack.client({ mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey() });
    await retry.connect();
    await expect(retry.openSession()).rejects.toThrow('owner_bound');
    // Restore the volume to before the approval, secret still set: the relay's owner-bound wins.
    stack.restore(preApproval);
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'merged');
    expect(stack.host.binding).toBe('bound');
    const afterRestore = stack.client({ mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey() });
    await afterRestore.connect();
    await expect(afterRestore.openSession()).rejects.toThrow('owner_bound');
  });

  it('ends with one owner after a crash at each binding step, a restore inside the window, and a copied secret (check 22, host half)', async () => {
    stack = await startCloudStack();
    // 1. The host dies after checking the owner secret, before its provisional write.
    let crashed = false;
    await stack.startHost({ crashAt: 'after-owner-check', onCrash: () => (crashed = true) });
    await until(() => stack.host.relayMerged, 5000, 'merged');
    const mac = stack.client({ mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey() });
    await mac.connect();
    await expect(mac.openSession(1500)).rejects.toThrow();
    expect(crashed).toBe(true);
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'merged');
    expect(stack.host.binding).toBe('fresh');

    // 2. The host dies after the provisional write, before the relay commit.
    crashed = false;
    await stack.startHost({ crashAt: 'after-provisional', onCrash: () => (crashed = true) });
    await until(() => stack.host.relayMerged, 5000, 'merged');
    mac.close();
    await mac.connect();
    await mac.openSession();
    await expect(mac.request({ type: 'bind' }, ['bind-provisional'], 1500)).rejects.toThrow();
    expect(crashed).toBe(true);
    const window = stack.snapshot();
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'merged');
    expect(stack.host.binding).toBe('provisional');

    // A restore inside the window: unconsumed-but-suspect. No other client, no push.
    stack.restore(window);
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'merged');
    expect(stack.host.binding).toBe('provisional');
    const phone = stack.client({ store: new MemoryClientStore({ pinnedHostKey: stack.execKey() }), credentials: { sessionTokens: [stack.phoneSession] } });
    await phone.connect();
    await expect(phone.openSession()).rejects.toThrow('waiting for approval');

    // A second device with a copied secret races the original Mac and wins the relay.
    const thief = stack.client({ mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey() });
    await thief.connect();
    await thief.openSession();
    const stolen = await approveCloudHost(thief, { ownerSecret: stack.ownerSecret, items: [], onCommitted: () => {} });
    expect(stolen.ok).toBe(true);
    mac.close();
    await mac.connect();
    await expect(mac.openSession()).rejects.toThrow('owner_bound');
    expect(stack.host.state.owner).toBe(thief.device.publicKey);

    // In the normal order, the original Mac commits and the copied secret is refused for good.
    await stack.close();
    stack = await startCloudStack();
    const { mac: owner, result } = await approveAsOwner(stack);
    expect(result.ok).toBe(true);
    const copied = stack.client({ mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey() });
    await copied.connect();
    await expect(copied.openSession()).rejects.toThrow('owner_bound');
    expect(stack.host.state.owner).toBe(owner.device.publicKey);
    expect(events(stack, 'handshake-refused').map((e) => e.data.reason)).toContain('owner_bound');
  }, 30_000); // Near the 5 s default alone; the full src/cloud run on CI is slower.

  it('tells the original Mac when another device claimed the host first (check 22, host half)', async () => {
    stack = await startCloudStack();
    const original = stack.client({ mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey() });
    await original.connect();
    await original.openSession();
    const thief = stack.client({ mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey() });
    await thief.connect();
    await thief.openSession();
    expect((await approveCloudHost(thief, { ownerSecret: stack.ownerSecret, items: [], onCommitted: () => {} })).ok).toBe(true);
    const result = await approveCloudHost(original, { ownerSecret: stack.ownerSecret, items: [item('A')], onCommitted: () => {} });
    expect(result).toMatchObject({ ok: false, reason: 'claimed', message: 'Your cloud host was claimed by another device' });
    expect(stack.host.store.vault().items).toEqual([]);
  });

  it('locks without the host: relay disconnect within 5 s, never "locked" (check 11)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, [item('A')]);
    const phone = await addPhone(stack, mac);
    await phone.attest();
    stack.host.freeze();
    const result = await lockCloud(phone);
    expect(result.relayDisconnect).toBe(true);
    expect(result.hostConfirmed).toBe(false);
    expect(result.elapsedMs).toBeLessThan(5000);
    const text = lockResultText(result);
    expect(text[0]).toBe('Disconnected, but the cloud host did not confirm. Treat its keys as exposed: revoke them at each vendor first.');
    expect(text.join(' ')).not.toMatch(/\blocked\b/i);
  });

  it('shows three revoke states and never merges them (check 23)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, [item('A'), item('B')]);
    const phone = await addPhone(stack, mac);
    await phone.attest();
    stack.host.freeze();
    const frozen = await revokeSecret(phone, 'A', 1, { hostTimeoutMs: 800 });
    expect(frozen.state).toBe('recorded-on-relay');
    stack.host.thaw();
    await phone.sync();
    expect(revokeState(phone.state, frozen.entry.id)).toBe('revoked-on-host');
    expect(stack.host.store.vault().items.map((i) => i.id)).toEqual(['B']);
    // The host's acknowledgement is signed by its identity key.
    const reply = await phone.request({ type: 'sync', entries: phone.state.log }, ['synced']);
    expect(verifyHostStatement(stack.execKey(), reply.ack)?.kind).toBe('log-ack');
    // With the relay blocked too, the entry waits in the outbox.
    phone.close();
    const blocked = await revokeSecret(phone, 'B', 1);
    expect(blocked.state).toBe('not-recorded');
    expect(phone.state.outbox.map((e) => e.id)).toContain(blocked.entry.id);
  });
});
