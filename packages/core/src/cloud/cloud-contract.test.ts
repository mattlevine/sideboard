import { mkdtempSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { answerCard, lockCloud, pushSecrets, resumeSession } from './client/client-flows.js';
import { enqueue, sendOp } from './client/client-outbox.js';
import { MemoryClientStore } from './client/client-state.js';
import { CLIENT_CAPS } from './client/cloud-client.js';
import { makeApproval, signApproval, type ApprovalAsk } from './approvals.js';
import { CloudHost } from './host/cloud-host.js';
import { CloudHostStore } from './host/host-store.js';
import { ADMISSION_KINDS, admission, featureAllowed, holdResponse, RELAY_LOG_KINDS_OPEN, type HostState } from './host/host-admission.js';
import { raiseCard } from './host/host-journal-ops.js';
import { ledgerApplied } from './host-ledger.js';
import { effectiveLogHash, KNOWN_LOG_KINDS } from './revocation-log.js';
import { consentCard } from './testing/cards.js';
import { startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { approveAsOwner } from './testing/flows.js';

/**
 * §19.1 R3, R4, R6 (#598): the admission contract fails closed, and mixed
 * versions keep working. There is no released S1 client library yet, so the
 * "previous release" peers are played in-tree: a client that sends no `caps`,
 * a host that sends no `features`.
 */

const ALLOWED: Record<HostState, string[]> = {
  serving: [...ADMISSION_KINDS],
  hold: ['handshake', 'pairing', 'sync', 'attest', 'audit'],
  draining: [],
  booting: [],
  stopped: [],
  locked: [],
};

function expectAdmission(host: { admission(kind: string): { allow: boolean } }, state: HostState) {
  for (const kind of [...ADMISSION_KINDS, 'bogus-kind']) {
    const decision = host.admission(kind) as { allow: boolean; reason?: string };
    expect([kind, decision.allow]).toEqual([kind, ALLOWED[state].includes(kind)]);
    if (!decision.allow) expect(decision.reason).toBeTruthy();
  }
}

describe('admission and mixed versions (§19.1 R3, R4, R6)', () => {
  let stack: CloudStack;
  const dirs: string[] = [];
  afterEach(async () => {
    await stack?.close();
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });

  it('denies every kind a state does not allow, and an unknown kind in every state (check 32)', async () => {
    // booting: a host that has not merged its relay copies yet.
    const dir = mkdtempSync(join(tmpdir(), 'admission-'));
    dirs.push(dir);
    const booting = new CloudHost({ store: new CloudHostStore(dir, randomBytes(32)), relayUrl: 'ws://127.0.0.1:1/remote', deviceId: 'd' });
    expect(booting.hostState).toBe('booting');
    expectAdmission(booting, 'booting');
    stack = await startCloudStack();
    expect(stack.host.hostState).toBe('hold');
    expectAdmission(stack.host, 'hold');
    expect(holdResponse(stack.host)).toMatchObject({ status: 503, headers: { 'Retry-After': '30' }, body: 'Your cloud host is waiting for one of your devices.' });
    const { mac } = await approveAsOwner(stack);
    expect(stack.host.hostState).toBe('serving');
    expectAdmission(stack.host, 'serving');
    expect(holdResponse(stack.host)).toBeNull();
    // Through the session too: an unknown operation in serving is denied with its reason.
    await expect(mac.request({ type: 'teleport' }, ['teleported'])).rejects.toThrow('unknown operation kind');
    stack.host.stop('draining');
    expectAdmission(stack.host, 'draining');
    expect(admission('draining', 'op', { admitted: true }).allow).toBe(true);
    stack.host.lockNow();
    expectAdmission(stack.host, 'locked');
    expect(holdResponse(stack.host)?.body).toBe('Your cloud host is locked.');
  });

  it('in hold answers status with its reason, and resume and operations with held (check 32)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'restarted');
    mac.close();
    await mac.openSession();
    await expect(mac.request({ type: 'status' }, ['status'])).rejects.toThrow('held');
    expect(await mac.request({ type: 'resume', cursor: null }, ['held', 'snapshot-required'])).toMatchObject({ type: 'held' });
    expect(await mac.request({ type: 'op-status', ops: [] }, ['held', 'op-status'])).toMatchObject({ type: 'held' });
  });

  it('a client from before R6 pairs, syncs and attests a new host, and may not run operations; a new client works with an old host (check 31, partial: no released S1 client library exists yet; older peers are played in-tree)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    // The previous client: no caps in its hello, so the host sends no features and the transcript is the old one.
    const old = stack.client({ store: new MemoryClientStore(structuredClone(mac.state)), caps: false });
    await old.connect();
    await old.openSession();
    expect(old.features).toBeNull();
    await old.sync();
    expect(await old.attest()).toBe(true);
    expect(await pushSecrets(old, [])).toMatchObject({ reason: expect.stringContaining('update needed') });
    old.close();
    // The previous host: no features. A new client uses sync and audit only, with no catch-up.
    mac.close();
    await stack.startHost({ features: null });
    await until(() => stack.host.relayMerged, 5000, 'old host');
    const before = mac.state.cursor;
    await resumeSession(mac);
    expect(mac.features).toBeNull();
    expect(stack.host.hold).toBe(false);
    expect(mac.state.cursor).toEqual(before);
  });

  it('shows an ask to a device without its approval kind as information only; the host refuses that device’s answer (check 31, partial: no released S1 client library exists yet; older peers are played in-tree)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    raiseCard(stack.host, consentCard('consent-1'));
    const limited = stack.client({ store: new MemoryClientStore(structuredClone(mac.state)), caps: { ...CLIENT_CAPS, approvalKinds: [] } });
    await resumeSession(limited);
    expect(limited.state.cards.find((c) => c.askId === 'consent-1')?.resolvedBy).toBeNull();
    await expect(answerCard(limited, 'consent-1', 'allow')).rejects.toThrow('Answer on a device with the latest app');
    const card = limited.state.cards.find((c) => c.askId === 'consent-1')!;
    const payload = makeApproval({ ask: { kind: card.kind, askId: card.askId, ...card.fields } as ApprovalAsk, host: limited.hostKey!, boot: limited.boot!, decision: 'allow', now: Date.now() });
    const item = enqueue(limited, 'approval', signApproval(limited.device.secretKey, payload) as unknown as Record<string, unknown>, { opId: payload.nonce });
    expect(await sendOp(limited, item)).toMatchObject({ view: 'refused', note: 'this device cannot answer that kind of card' });
  });

  it('a new proto with no overlap gets Update needed and keeps only the relay half of Lock (check 31, partial: no released S1 client library exists yet; older peers are played in-tree)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const future = stack.client({ store: new MemoryClientStore(structuredClone(mac.state)), caps: { ...CLIENT_CAPS, proto: 2 } });
    await future.connect();
    await expect(future.openSession()).rejects.toThrow('update needed');
    expect(future.state.localAudit.some((r) => r.event === 'update-needed')).toBe(true);
    const lock = await lockCloud(future, { hostWaitMs: 500 });
    expect(lock.relayDisconnect).toBe(true);
  });

  it('keeps revoke-connector in force and passes a later release’s kind through host and client with equal hashes (check 31, partial: no released S1 client library exists yet; older peers are played in-tree)', async () => {
    stack = await startCloudStack();
    const { mac } = await approveAsOwner(stack);
    const cut = mac.sign('revoke-connector', { grantId: 'claude-ai-7' });
    const future = mac.sign('pause-assistants', { until: 9 });
    await mac.flushOutbox();
    await mac.sync();
    expect(stack.host.state.revokedConnectors).toEqual(['claude-ai-7']);
    expect(stack.host.logEntries.some((e) => e.id === future.id)).toBe(true);
    expect(ledgerApplied(stack.host.ledger).has(cut.id)).toBe(true);
    expect(ledgerApplied(stack.host.ledger).has(future.id)).toBe(false);
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'restarted');
    mac.close();
    await resumeSession(mac);
    expect(stack.host.hold).toBe(false);
    expect(mac.effectiveHash()).toBe(effectiveLogHash(stack.host.logEntries, stack.host.state));
  });

  it('serves Assistants only when the host enforces revoke-connector and the relay keeps new kinds (check 31, partial: no released S1 client library exists yet; older peers are played in-tree)', async () => {
    stack = await startCloudStack();
    const health = (await (await fetch(`${stack.origin}/health`)).json()) as { features: string[] };
    expect(health.features).toContain(RELAY_LOG_KINDS_OPEN);
    expect(featureAllowed('connector', { logKinds: [...KNOWN_LOG_KINDS] }, health.features)).toEqual({ ok: true });
    expect(featureAllowed('connector', { logKinds: ['lock'] }, health.features)).toMatchObject({ ok: false, why: expect.stringContaining('revoke-connector') });
    expect(featureAllowed('connector', { logKinds: [...KNOWN_LOG_KINDS] }, ['device-kinds', 'enroll'])).toMatchObject({ ok: false, why: expect.stringContaining('log-kinds-open') });
    expect(stack.host.features?.logKinds).toContain('revoke-connector');
  });
});
