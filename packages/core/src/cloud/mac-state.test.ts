import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { approveCloudHost } from './client/client-flows.js';
import { consumeOwnerSecret, MacClientStore, macCloudStatePath, readMacCloudState, recordOwnerCommit, updateMacCloudState } from './mac-state.js';
import { canary, startCloudStack, type CloudStack } from './testing/cloud-stack.js';

describe("the owner Mac's cloud state", () => {
  let stack: CloudStack | null = null;
  let dir: string;
  afterEach(async () => {
    await stack?.close();
    stack = null;
    rmSync(dir, { recursive: true, force: true });
  });

  it('keeps the owner secret only until the commit, then drops it (check 6, Mac half) and holds no canary (check 4, Mac half)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mac-cloud-'));
    stack = await startCloudStack();
    // What `deploy` writes.
    updateMacCloudState((s) => ({ ...s, execKey: stack!.execKey(), ownerSecret: stack!.ownerSecret, ownerSecretState: 'set' }), dir);
    expect(() => consumeOwnerSecret(dir)).toThrow('not committed yet');
    expect(statSync(macCloudStatePath(dir)).mode & 0o777).toBe(0o600);

    const state = readMacCloudState(dir);
    const mac = stack.client({ mode: 'owner', ownerSecret: state.ownerSecret!, execKey: state.execKey!, store: new MacClientStore(dir) });
    await mac.connect();
    await mac.openSession();
    const secret = canary();
    const result = await approveCloudHost(mac, {
      ownerSecret: state.ownerSecret!,
      items: [{ id: 'k', project: '', name: 'K', kind: 'env', version: 1, value: secret, cloudOnly: true }],
      onCommitted: (entry) => recordOwnerCommit(entry, Date.now(), dir),
    });
    expect(result.ok).toBe(true);
    expect(readMacCloudState(dir).ownerBound?.entryId).toBe(result.ok ? result.ownerBound.id : '');
    consumeOwnerSecret(dir);
    const raw = readFileSync(macCloudStatePath(dir), 'utf8');
    expect(raw).not.toContain(stack.ownerSecret);
    expect(raw).not.toContain(secret);
    expect(raw).not.toContain(stack.host.identity.secretKey);
    expect(readMacCloudState(dir).ownerSecretState).toBe('consumed');
    // The device key lives in its own file, not in state.json.
    expect(raw).not.toContain(mac.device.secretKey);
    expect(new MacClientStore(dir).load().device?.publicKey).toBe(mac.device.publicKey);
  });
});
