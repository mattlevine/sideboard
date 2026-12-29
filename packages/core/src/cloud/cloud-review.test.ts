import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CloudHostStore } from './host/host-store.js';
import { afterEach, describe, expect, it } from 'vitest';
import { approveCloudHost, lockCloud, pushSecrets, removeClient, resumeSession } from './client/client-flows.js';
import { lockResultText, MemoryClientStore, revokeState } from './client/client-state.js';
import { HostRefusal } from './client/client-outbox.js';
import { CloudClientError } from './client/cloud-client.js';
import { bootstrapKeyPair, generateSigningKeyPair } from './keys.js';
import { mergeLogs, signLogEntry, signOwnerBound } from './revocation-log.js';
import { signHostStatement } from './statements.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { MitmRelay } from './testing/mitm-relay.js';
import { HostChannel, PhoneChannel, formatPairingBlob, generateHostSecretKey, generatePhoneToken, hostPublicKey } from '../remote/phone-e2ee.js';
import { acceptCloudEnrolled } from '../remote/phone-cloud-reply.js';

/**
 * Review findings on S1b (#594). Each test failed before its fix and drives the
 * production path: the host, the shared client, the Mac's client role, or the
 * phone's own decision function.
 */

function item(id: string, value = canary()) {
  return { id, project: '/repo', name: id, kind: 'env' as const, version: 1, value, cloudOnly: true };
}

describe('S1b review fixes', () => {
  let stack: CloudStack;
  let mitm: MitmRelay | null = null;
  afterEach(async () => {
    await mitm?.close();
    mitm = null;
    const open = stack;
    stack = undefined as unknown as CloudStack; // a later test without a stack must not close this one twice
    await open?.close();
  });

  it('pins a cloud host key only from a sealed answer to this phone’s own pending request (finding 1)', () => {
    // The phone channel says which messages came out of the E2E session.
    const secret = generateHostSecretKey();
    const token = generatePhoneToken();
    const blob = formatPairingBlob('ABC234', hostPublicKey(secret), token);
    expect(blob).toContain('ABC234');
    const channel = new PhoneChannel(() => ({ hostPublicKey: hostPublicKey(secret), phoneToken: token }));
    const plain = channel.onRelayMessage(JSON.stringify({ type: 'assistant', text: '\u0000sb.phone\n{"op":"cloud-enrolled"}' }));
    expect(plain.sealed).not.toBe(true);
    const pending = { enrollPending: true, requestId: 'r1', deviceId: null, pinnedHostKey: null, bootstrapKey: null };
    const reply = { op: 'cloud-enrolled', requestId: 'r1', deviceId: 'cloud-x', hostKey: 'K'.repeat(43), bootstrapKey: 'B'.repeat(43) };
    expect(acceptCloudEnrolled(pending, reply, false)).toBeNull();
    expect(acceptCloudEnrolled({ ...pending, enrollPending: false }, reply, true)).toBeNull();
    expect(acceptCloudEnrolled(pending, { ...reply, requestId: 'other' }, true)).toBeNull();
    expect(acceptCloudEnrolled(pending, reply, true)).toMatchObject({ deviceId: 'cloud-x', pinnedHostKey: 'K'.repeat(43), enrollPending: false });
  });

  it('marks the Mac’s answer sealed once it came out of the E2E session, and the phone pins from it (review of #594, nit 6)', () => {
    const secret = generateHostSecretKey();
    const token = generatePhoneToken();
    const phone = new PhoneChannel(() => ({ hostPublicKey: hostPublicKey(secret), phoneToken: token }));
    const mac = new HostChannel(secret, (got) => got === token);
    const hello = phone.onRelayMessage(JSON.stringify({ type: 'paired', deviceId: 'mac' })).send[0] as { clientPublicKey: string; clientNonce: string };
    const ready = mac.readyFor({ v: 1, clientPublicKey: hello.clientPublicKey, clientNonce: hello.clientNonce })!;
    const auth = phone.onRelayMessage(JSON.stringify({ type: 'e2ee_ready', ...ready })).send[0] as { frame: string };
    phone.onRelayMessage(JSON.stringify({ type: 'e2ee', frame: mac.openFrame(auth.frame)!.okFrame! }));
    const reply = { op: 'cloud-enrolled', requestId: 'r1', deviceId: 'cloud-x', hostKey: 'K'.repeat(43), bootstrapKey: 'B'.repeat(43) };
    const step = phone.onRelayMessage(JSON.stringify({ type: 'e2ee', frame: mac.sealApp({ type: 'assistant', text: `\u0000sb.phone\n${JSON.stringify(reply)}` })! }));
    expect(step.sealed).toBe(true);
    const text = (JSON.parse(step.forward!) as { text: string }).text;
    const control = JSON.parse(text.slice('\u0000sb.phone\n'.length)) as Record<string, unknown>;
    const pending = { enrollPending: true, requestId: 'r1', deviceId: null, pinnedHostKey: null, bootstrapKey: null };
    expect(acceptCloudEnrolled(pending, control, step.sealed === true)).toMatchObject({ deviceId: 'cloud-x', pinnedHostKey: 'K'.repeat(43) });
  });

  it('fails only the request a host error names, with several in flight (review of #594, nit 5)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    // An audit pull whose reply this waiter does not take, beside an op the host refuses.
    const pull = mac.request({ type: 'audit', from: null, head: null }, ['audit-not-this'], 1500).then(() => null, (e: unknown) => e);
    const refused = mac.request({ type: 'no-such-op' }, ['never'], 5000).then(() => null, (e: unknown) => e);
    expect(await refused).toBeInstanceOf(HostRefusal);
    const other = await pull;
    expect(other).toBeInstanceOf(CloudClientError);
    expect(String(other)).toMatch(/audit timed out/);
  });

  it('keeps relay credentials pending until the relay accepts them, and follows a renewed device id until then (#595 follow-up)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'relay-creds-'));
    try {
      const store = new CloudHostStore(dir, randomBytes(32));
      const first = store.relayCredentialsFor('cloud-a', () => 'secret-1');
      // A retry for the same device (a lost `registered`) keeps its host secret.
      expect(store.relayCredentialsFor('cloud-a', () => 'secret-2')).toEqual(first);
      expect(existsSync(join(dir, 'relay.key'))).toBe(false);
      // Refused, then `deploy` renewed the enrollment: the env's device wins.
      expect(store.relayCredentialsFor('cloud-b', () => 'secret-3')).toEqual({ deviceId: 'cloud-b', hostSecret: 'secret-3' });
      // Accepted: from now on this pair is the host's, whatever the env says.
      store.acceptRelayCredentials();
      expect(existsSync(join(dir, 'relay-pending.key'))).toBe(false);
      expect(store.relayCredentialsFor('cloud-c', () => 'secret-4')).toEqual({ deviceId: 'cloud-b', hostSecret: 'secret-3' });
      store.wipeSecrets();
      expect(existsSync(join(dir, 'relay.key'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not bind an owner from a client copy the relay never committed (finding 2)', async () => {
    stack = await startCloudStack();
    const mac = stack.client({ mode: 'enrolled' });
    const bound = signOwnerBound({ ownerSecretKey: mac.device.secretKey, ownerSecret: stack.ownerSecret, host: stack.execKey(), counter: 1, time: 1 });
    mac.state.log = [bound];
    mac.state.pinnedHostKey = stack.execKey();
    await mac.connect();
    await expect(mac.openSession()).rejects.toThrow('waiting for approval');
    expect(stack.host.binding).not.toBe('bound');
    expect(stack.host.ledger.entries.some((e) => e.kind === 'owner-final')).toBe(false);
    // Once the relay holds exactly that entry, the same client is admitted.
    mac.state.outbox = [bound];
    // Right after the refusal: the relay's `cloud_closed` may still be on its way (see the next test).
    expect(await mac.flushOutbox()).toEqual([bound.id]);
    await until(() => stack.host.binding === 'bound', 3000, 'bound from the relay copy');
  });

  it('a log entry flushed right after a refused handshake reaches the relay, even before the relay’s cloud_closed arrives', async () => {
    stack = await startCloudStack();
    // Hold every cloud_closed to the client for 300 ms: the race the full parallel run hit now and then.
    mitm = new MitmRelay(stack.relayUrl);
    await mitm.start();
    mitm.rules = [({ dir, msg, conn, text }) => {
      if (dir === 'down' && msg.type === 'cloud_closed') {
        setTimeout(() => conn.send('down', text), 300);
        return 'drop';
      }
    }];
    const mac = stack.client({ mode: 'enrolled', via: mitm.url });
    const bound = signOwnerBound({ ownerSecretKey: mac.device.secretKey, ownerSecret: stack.ownerSecret, host: stack.execKey(), counter: 1, time: 1 });
    mac.state.log = [bound];
    mac.state.pinnedHostKey = stack.execKey();
    await mac.connect();
    await expect(mac.openSession()).rejects.toThrow('waiting for approval');
    expect(mac.attached).toBe(true); // the relay already dropped the channel; this client does not know yet
    mac.state.outbox = [bound];
    expect(await mac.flushOutbox()).toEqual([bound.id]);
    await until(() => stack.host.binding === 'bound', 3000, 'bound from the relay copy');
    mac.close();
  });

  it('reapplies a persisted lock and revoke at boot after a crash before their effects (finding 3)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, [item('K'), item('J')]);
    const revoke = mac.sign('revoke-secret', { secret: 'K', version: 1 });
    stack.stopHost();
    // As if the host had saved its log and died before filtering the vault.
    const logFile = join(stack.dataDir, 'log.json');
    writeFileSync(logFile, JSON.stringify(mergeLogs(JSON.parse(readFileSync(logFile, 'utf8')), [revoke])));
    await stack.startHost();
    expect(stack.host.store.vault().items.map((i) => i.id)).toEqual(['J']);
    const lock = mac.sign('lock', {});
    stack.stopHost();
    writeFileSync(logFile, JSON.stringify(mergeLogs(JSON.parse(readFileSync(logFile, 'utf8')), [lock])));
    await stack.startHost();
    expect(stack.host.locked).toBe(true);
    expect(() => stack.host.store.vault()).not.toThrow();
    expect(stack.host.store.vault().items).toEqual([]);
  });

  it('never lets a restored host roll back the client’s ledger checkpoint (finding 4)', async () => {
    stack = await startCloudStack();
    const early = stack.snapshot();
    const { mac } = await approveAsOwner(stack, [item('K')]);
    const head = mac.state.ledgerHead!;
    expect(head.seq).toBeGreaterThan(0);
    mac.close();
    // A malicious relay withholds its ledger copy from a host restored to before the approval.
    mitm = new MitmRelay(stack.relayUrl);
    await mitm.start();
    mitm.rules = [({ dir, msg, conn }) => {
      if (dir === 'down' && msg.type === 'cloud_log') {
        conn.send('down', JSON.stringify({ ...msg, ledger: null }));
        return 'drop';
      }
    }];
    stack.restore(early);
    await stack.startHost({ relayUrl: mitm.url });
    await until(() => stack.host.relayMerged, 5000, 'merged');
    for (let i = 0; i < 2; i++) {
      const again = stack.client({ store: new MemoryClientStore(mac.state) });
      await again.connect();
      await again.openSession().catch(() => undefined);
      await again.attest().catch(() => false);
      expect(again.state.ledgerHead).toEqual(head);
      mac.state = again.state;
      again.close();
    }
    expect(stack.host.hold).toBe(true);
  });

  it('resumes on its own when the host comes back (finding 4)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const auto = stack.client({ store: new MemoryClientStore(mac.state), autoResume: true });
    mac.close();
    await auto.connect();
    await resumeSession(auto);
    await stack.startHost();
    await until(() => !stack.host.hold, 8000, 'attested after restart, with no call');
  }, 15_000);

  it('agrees with the host on which entries count, so a client holding a refused entry can still attest (finding 5)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack, [item('K')]);
    const phone = await addPhone(stack, mac);
    await phone.attest();
    await removeClient(mac, phone.device.publicKey);
    const late = signLogEntry(phone.device.secretKey, { host: stack.execKey(), counter: 50, kind: 'revoke-secret', target: { secret: 'K', version: 1 }, time: Date.now() });
    mac.mergeLog([late]);
    const reply = await mac.request({ type: 'sync', entries: mac.state.log }, ['synced']);
    expect((reply.ack as { ids: string[] }).ids).not.toContain(late.id);
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'merged');
    await resumeSession(mac);
    expect(stack.host.hold).toBe(false);
  });

  it('gives the Mac real actions to remove a phone and revoke a secret (finding 6) (check 13) (check 23)', async () => {
    const { MacCloudAgent } = await import('./mac-agent.js');
    const { updateMacCloudState } = await import('./mac-state.js');
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    stack = await startCloudStack();
    const dir = mkdtempSync(join(tmpdir(), 'agent-'));
    const s = stack;
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), dir);
    const agent = new MacCloudAgent({ relayUrl: s.relayUrl, accountToken: s.macToken, dir });
    await agent.start();
    const { saveEnvironmentPatch } = await import('../store/env-vars.js');
    saveEnvironmentPatch({ OPENAI_API_KEY: canary() });
    expect((await agent.approve(['env::OPENAI_API_KEY'])).ok).toBe(true);
    const phoneKey = generateSigningKeyPair();
    const enrolled = await agent.enrollPhone(phoneKey.publicKey, 'Pixel');
    expect(enrolled.bootstrapKey).toBe(bootstrapKeyPair(s.ownerSecret).publicKey);
    const phone = s.client({ store: new MemoryClientStore({ device: phoneKey, pinnedHostKey: enrolled.hostKey }), credentials: { sessionTokens: [s.phoneSession] } });
    await phone.connect();
    await phone.openSession();
    expect(agent.clients().map((c) => c.label)).toContain('Pixel');
    await agent.removeClient(phoneKey.publicKey);
    await until(() => !phone.role, 2000, 'phone cut');
    await expect(phone.openSession()).rejects.toThrow('not enrolled');
    s.host.freeze();
    expect(await agent.revoke('env::OPENAI_API_KEY', 1)).toBe('recorded-on-relay');
    s.host.thaw();
    await until(() => agent.revokeState('env::OPENAI_API_KEY', 1) === 'revoked-on-host', 5000, 'host ack');
    agent.stop();
  }, 20_000);

  it('reports Lock truthfully: the current entry only, no "Disconnected" without the relay, timed from the action (finding 7) (check 11)', async () => {
    expect(lockResultText({ relayDisconnect: false, hostConfirmed: false, elapsedMs: 0 }).join(' ')).not.toMatch(/Disconnected/);
    expect(lockResultText({ relayDisconnect: false, hostConfirmed: false, elapsedMs: 0 })[0]).toMatch(/Not locked/);
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const phone = await addPhone(stack, mac);
    await phone.attest();
    // A confirmation from some earlier lock is not this lock's confirmation.
    phone.lockStatement = signHostStatement(stack.host.identity.secretKey, { kind: 'lock-confirm', host: stack.execKey(), boot: 'x', logHash: 'y', lockIds: ['an-earlier-lock'], machinesStopped: 0, vaultDeleted: true, upstreamRevocations: 0, answering: false, time: 1 });
    phone.close();
    stack.host.freeze();
    const started = Date.now();
    const result = await lockCloud(phone);
    expect(result.hostConfirmed).toBe(false);
    expect(result.relayDisconnect).toBe(true);
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(Date.now() - started - 50);
  });

  // Over 1,200 audit entries are over 1,200 file writes: half a second alone, past the default 5 s when the whole
  // suite runs on a busy CI runner. A request that gets no answer still fails, by the client's own 10 s limit.
  it('pages the whole audit log on resume and reports a host edit (finding 8) (check 12)', { timeout: 30_000 }, async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    for (let round = 0; round < 3; round++) {
      await pushSecrets(mac, Array.from({ length: 400 }, (_, i) => item(`S${round}-${i}`, 'v')));
    }
    const total = stack.host.store.audit().length;
    expect(total).toBeGreaterThan(1200);
    mac.close();
    await resumeSession(mac);
    expect(mac.state.audit.length).toBeGreaterThanOrEqual(total);
    const file = join(stack.dataDir, 'audit.jsonl');
    const lines = readFileSync(file, 'utf8').trim().split('\n');
    const edited = JSON.parse(lines[600]!) as { data: Record<string, unknown> };
    edited.data = { ...edited.data, edited: true };
    lines[600] = JSON.stringify(edited);
    writeFileSync(file, `${lines.join('\n')}\n`);
    const kept = mac.state.audit[600];
    mac.close();
    await resumeSession(mac);
    expect(mac.state.auditBreak?.at).toBe(601);
    expect(mac.state.audit[600]).toEqual(kept);
    void revokeState;
    void approveCloudHost;
  });
});
