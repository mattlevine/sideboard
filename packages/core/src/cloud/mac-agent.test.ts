import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { saveEnvironmentPatch } from '../store/env-vars.js';
import { generateSigningKeyPair } from './keys.js';
import { MemoryClientStore } from './client/client-state.js';
import { MacCloudAgent } from './mac-agent.js';
import { readMacCloudState, updateMacCloudState } from './mac-state.js';
import type { CloudClient } from './client/cloud-client.js';
import { openNodeSocket } from './client/node-socket.js';
import type { WebSocketLike } from './client/client-types.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';

describe('the desktop client role (MacCloudAgent)', () => {
  let stack: CloudStack | null = null;
  let agent: MacCloudAgent | null = null;
  let dir = '';
  afterEach(async () => {
    agent?.stop();
    await stack?.close();
    stack = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  async function setup(execKey?: string, openSocket?: (url: string) => WebSocketLike) {
    dir = mkdtempSync(join(tmpdir(), 'mac-agent-'));
    stack = await startCloudStack();
    const s = stack;
    updateMacCloudState(
      (state) => ({
        ...state,
        relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin },
        execKey: execKey ?? s.execKey(),
        ownerSecret: s.ownerSecret,
        ownerSecretState: 'set',
      }),
      dir,
    );
    agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir, ...(openSocket ? { openSocket } : {}) });
    await agent.start();
    return s;
  }

  it('attaches again after the relay socket drops, with nothing else to prompt it (F11)', { timeout: 30_000 }, async () => {
    const sockets: WebSocketLike[] = [];
    await setup(undefined, (url) => {
      const ws = openNodeSocket(url);
      sockets.push(ws);
      return ws;
    });
    expect((await agent!.approve([])).ok).toBe(true);
    const client = () => (agent as unknown as { client: CloudClient }).client;
    await until(() => Boolean(client().role), 10_000, 'the first session');
    const before = sockets.length;
    sockets.at(-1)!.close();
    await until(() => sockets.length > before && Boolean(client().role), 10_000, 'a session again');
  });

  it('approves only on a key match, pushes once, syncs a changed value by version, enrolls a phone, and locks', async () => {
    const first = canary();
    saveEnvironmentPatch({ ANTHROPIC_API_KEY: first });
    const s = await setup();
    expect(agent!.status().view.kind).toBe('approve');
    const candidate = agent!.candidates().find((c) => c.key === 'ANTHROPIC_API_KEY')!;
    expect(candidate.pushed).toBe(false);
    const approved = await agent!.approve([candidate.id]);
    expect(approved.ok).toBe(true);
    expect(s.host.store.vault().items).toMatchObject([{ id: candidate.id, version: 1, value: first }]);
    expect(readMacCloudState(dir).ownerBound).toBeTruthy();
    expect(agent!.status().view.kind).toBe('none');

    const second = canary();
    saveEnvironmentPatch({ ANTHROPIC_API_KEY: second });
    expect(await agent!.syncSecrets()).toEqual([candidate.id]);
    expect(s.host.store.vault().items).toMatchObject([{ id: candidate.id, version: 2, value: second }]);
    expect(JSON.stringify(readMacCloudState(dir))).not.toContain(second);

    const phoneKey = generateSigningKeyPair();
    const enrolled = await agent!.enrollPhone(phoneKey.publicKey, 'Phone');
    expect(enrolled.hostKey).toBe(s.execKey());
    const phone = s.client({ store: new MemoryClientStore({ device: phoneKey, pinnedHostKey: enrolled.hostKey }), credentials: { sessionTokens: [s.phoneSession] } });
    await phone.connect();
    await expect(phone.openSession()).resolves.toMatchObject({ type: 'welcome', role: 'client' });

    const lock = await agent!.lockMyCloud();
    expect(lock).toMatchObject({ relayDisconnect: true, hostConfirmed: true });
    expect(s.host.locked).toBe(true);
  });

  it('keeps a pushed key listed and revocable after its local copy is deleted (review of #626)', async () => {
    saveEnvironmentPatch({ REGISTRY_API_KEY: canary() });
    const s = await setup();
    const candidate = agent!.candidates().find((c) => c.key === 'REGISTRY_API_KEY')!;
    expect((await agent!.approve([candidate.id], [candidate.id])).ok).toBe(true);
    saveEnvironmentPatch({ REGISTRY_API_KEY: null });
    expect(agent!.candidates().some((c) => c.key === 'REGISTRY_API_KEY')).toBe(false);
    expect(agent!.cloudSecrets()).toMatchObject([{ id: candidate.id, key: 'REGISTRY_API_KEY', project: '', version: 1, revoke: null, cloudOnly: true }]);
    expect(await agent!.revoke(candidate.id, 1)).toBe('revoked-on-host');
    expect(agent!.cloudSecrets()).toMatchObject([{ id: candidate.id, key: 'REGISTRY_API_KEY', revoke: 'revoked-on-host' }]);
    expect(s.host.state.revoked).toContain(`${candidate.id}@1`);
  });

  it('never syncs a revoked key back: a replacement added locally waits for a new approval (third review of #626)', async () => {
    const leaked = canary();
    saveEnvironmentPatch({ REGISTRY_API_KEY: leaked });
    const s = await setup();
    const candidate = agent!.candidates().find((c) => c.key === 'REGISTRY_API_KEY')!;
    expect((await agent!.approve([candidate.id], [candidate.id])).ok).toBe(true);
    expect(await agent!.revoke(candidate.id, 1)).toBe('revoked-on-host');
    const replacement = canary();
    saveEnvironmentPatch({ REGISTRY_API_KEY: replacement });
    expect(await agent!.syncSecrets()).toEqual([]);
    expect(JSON.stringify(s.host.store.vault())).not.toContain(replacement);
    expect(agent!.cloudSecrets()).toMatchObject([{ id: candidate.id, version: 1, revoke: 'revoked-on-host' }]);
  });

  it('keeps Approve off when the relay key does not match the exec key (check 1, desktop half)', async () => {
    const s = await setup(generateSigningKeyPair().publicKey);
    const status = agent!.status();
    expect(status.view.kind).toBe('mismatch');
    expect(await agent!.approve([])).toMatchObject({ ok: false });
    expect(s.host.binding).toBe('fresh');
  });
});
