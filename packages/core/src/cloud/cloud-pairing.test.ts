import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { lockCloud } from './client/client-flows.js';
import { MemoryClientStore } from './client/client-state.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';

function grepTree(dir: string, needle: string): string[] {
  const hits: string[] = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) hits.push(...grepTree(path, needle));
    else if (readFileSync(path).includes(needle)) hits.push(path);
  }
  return hits;
}

describe('cloud host pairing, push and lock', () => {
  let stack: CloudStack;
  afterEach(async () => {
    await stack?.close();
  });

  it('pairs with the deploying Mac, pushes once, and keeps the canary only in the encrypted vault (check 4)', async () => {
    stack = await startCloudStack();
    const secret = canary();
    const { mac, result } = await approveAsOwner(stack, [
      { id: 'env:/repo:ANTHROPIC_API_KEY', project: '/repo', name: 'ANTHROPIC_API_KEY', kind: 'env', version: 1, value: secret, cloudOnly: true },
    ]);
    expect(result.ok).toBe(true);
    expect(stack.host.binding).toBe('bound');
    expect(stack.host.hold).toBe(false);
    expect(stack.host.store.vault().items.map((i) => i.value)).toEqual([secret]);
    // Plaintext search of the volume, the relay database, and the Mac's state.
    expect(grepTree(stack.dataDir, secret)).toEqual([]);
    expect(grepTree(join(stack.dir, 'relay'), secret)).toEqual([]);
    expect(JSON.stringify(mac.state)).not.toContain(secret);
    const status = await mac.request({ type: 'status' }, ['status']);
    expect(JSON.stringify(status)).not.toContain(secret);
    expect(status.secrets).toEqual([{ id: 'env:/repo:ANTHROPIC_API_KEY', name: 'ANTHROPIC_API_KEY', project: '/repo', kind: 'env', version: 1 }]);
  });

  it('locks from the phone with two separate results, host-confirmed within 10 s (check 10)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, [
      { id: 'k', project: '', name: 'K', kind: 'env', version: 1, value: canary(), cloudOnly: true },
    ]);
    const phone = await addPhone(stack, mac);
    await phone.attest();
    const result = await lockCloud(phone);
    expect(result.relayDisconnect).toBe(true);
    expect(result.hostConfirmed).toBe(true);
    expect(result.elapsedMs).toBeLessThan(10_000);
    expect(phone.lockStatement).toMatchObject({ kind: 'lock-confirm', vaultDeleted: true, answering: false });
    expect(stack.host.locked).toBe(true);
    expect(readdirSync(stack.dataDir)).not.toContain('vault.json');
    // The relay no longer lists the cloud host; any further client operation is refused.
    const rows = await fetch(`${stack.origin}/remote/cloud`, { headers: { Authorization: `Bearer ${stack.macToken}` } }).then((r) => r.json());
    expect((rows as { hosts: unknown[] }).hosts).toEqual([]);
    await until(() => !stack.host.sessions.size, 2000, 'host closed its sessions');
    const again = stack.client({ store: new MemoryClientStore(mac.state) });
    await expect(again.connect()).rejects.toThrow('cloud host not found');
  });
});
