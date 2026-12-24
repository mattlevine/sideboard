import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { saveEnvironmentPatch } from '../store/env-vars.js';
import { answerCard, approveCloudHost, pushSecrets, resumeSession, type PushItem } from './client/client-flows.js';
import { enqueue, MemorySecretSource, replayOutbox, sendOp } from './client/client-outbox.js';
import { MemoryClientStore, outboxStatus, OUTBOX_TEXT } from './client/client-state.js';
import { generateSigningKeyPair } from './keys.js';
import { MacCloudAgent } from './mac-agent.js';
import { readMacCloudState, updateMacCloudState } from './mac-state.js';
import { opFingerprint } from './op-envelope.js';
import { raiseCard } from './host/host-journal-ops.js';
import { consentCard } from './testing/cards.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { MitmRelay } from './testing/mitm-relay.js';

/**
 * §19.1 R2 (#598): operations with durable receipts, the outbox, approval
 * reconciliation, and the outbox holding no secrets (T12k).
 */

const DAY = 24 * 60 * 60 * 1000;
const item = (id: string, value = canary()): PushItem => ({ id, project: '/repo', name: id, kind: 'env', version: 1, value, cloudOnly: true });
const audits = (stack: CloudStack, event: string, id: string) => stack.host.store.audit().filter((e) => e.event === event && JSON.stringify(e.data).includes(`"${id}"`));

describe('receipts, the outbox and approvals (§19.1 R2)', () => {
  let stack: CloudStack;
  let mitm: MitmRelay;
  let blocked = false;
  let dropReplies = 0;
  let delayReplies = 0;
  afterEach(async () => {
    await mitm?.close();
    await stack?.close();
    blocked = false;
    dropReplies = 0;
    delayReplies = 0;
  });

  async function setup(clock: { skew: number } = { skew: 0 }) {
    stack = await startCloudStack();
    await stack.startHost({ now: () => Date.now() + clock.skew });
    await until(() => stack.host.relayMerged, 5000, 'merged');
    mitm = new MitmRelay(stack.relayUrl);
    await mitm.start();
    mitm.rules = [({ dir, msg, conn, text }) => {
      if (msg.type !== 'cloud_frame') return;
      if (dir === 'up' && blocked) return 'drop';
      if (dir === 'down' && delayReplies > 0) {
        setTimeout(() => conn.send('down', text), delayReplies);
        return 'drop';
      }
      if (dir === 'down' && dropReplies > 0) {
        dropReplies--;
        return 'drop';
      }
    }];
    const store = new MemoryClientStore();
    const secrets = new MemorySecretSource();
    const open = () => stack.client({ store, secrets, mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey(), via: mitm.url, now: () => Date.now() + clock.skew });
    const mac = open();
    await mac.connect();
    await mac.openSession();
    expect((await approveCloudHost(mac, { ownerSecret: stack.ownerSecret, items: [], onCommitted: () => {} })).ok).toBe(true);
    return { mac, open, store, secrets };
  }

  it('applies an operation once across three transmissions, returns the receipt to each retry, and refuses the opId with another fingerprint (check 28)', async () => {
    const { mac } = await setup();
    blocked = true;
    const queued = await pushSecrets(mac, [item('A')], { timeoutMs: 500 });
    const opId = queued.queued!;
    expect(outboxStatus(mac.state, opId, Date.now())).toBe('sending');
    expect(OUTBOX_TEXT[outboxStatus(mac.state, opId, Date.now() + 6000) as 'queued']).toBe('Queued until online');
    blocked = false;
    mac.close();
    await mac.openSession();
    dropReplies = 1;
    await replayOutbox(mac, 500);
    mac.close();
    await resumeSession(mac);
    expect(mac.state.opsDone.find((d) => d.opId === opId)).toMatchObject({ view: 'applied', attempts: 3 });
    expect(audits(stack, 'secret-pushed', 'A')).toHaveLength(1);
    const principal = mac.device.publicKey;
    const other = { items: [item('Z')] };
    const reused = await mac.request({ type: 'op', opId, kind: 'push', target: 'host', principal, payload: other, fp: opFingerprint({ kind: 'push', target: 'host', principal, payload: other }), createdAt: Date.now() }, ['op-result']);
    expect(reused).toMatchObject({ state: 'refused', outcome: { reason: 'opId-reused' } });
    expect(stack.host.store.vault().items.map((i) => i.id)).toEqual(['A']);
  });

  it('matches a late reply to its own operation by opId, never to the request waiting now (third review of #600, #1)', async () => {
    const { mac } = await setup();
    delayReplies = 1500;
    // Past its 1 s wait: unknown, still queued.
    const first = await pushSecrets(mac, [item('L1')], { timeoutMs: 1000 });
    expect(first.queued).toBeTruthy();
    // The next push is waiting when the first one's reply arrives.
    const second = await pushSecrets(mac, [item('L2')], { timeoutMs: 4000 });
    expect(second).toMatchObject({ view: 'applied', stored: ['L2'] });
    // The late reply finished its own operation.
    expect(mac.state.opsDone.find((d) => d.opId === first.queued)).toMatchObject({ view: 'applied', outcome: { stored: ['L1'] } });
    expect(mac.state.ops).toEqual([]);
  });

  it('answers a retry after a crash between commit and reply from the receipt, and op-status from the named owner (check 28)', async () => {
    const { mac } = await setup();
    let crashed = false;
    await stack.startHost({ crashAt: 'after-op-commit', onCrash: () => (crashed = true) });
    await until(() => stack.host.relayMerged, 5000, 'merged');
    mac.close();
    await resumeSession(mac);
    const queued = await pushSecrets(mac, [item('B')], { timeoutMs: 1000 });
    expect(crashed).toBe(true);
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'restarted');
    mac.close();
    await resumeSession(mac);
    expect(mac.state.opsDone.find((d) => d.opId === queued.queued)?.view).toBe('applied');
    expect(audits(stack, 'secret-pushed', 'B')).toHaveLength(1);
    const status = await mac.request({ type: 'op-status', ops: [{ opId: queued.queued, owner: 'host' }, { opId: 'n'.repeat(22), owner: 'host' }, { opId: queued.queued, owner: 'workspace:w1' }] }, ['op-status']);
    expect((status.results as { state: string }[]).map((r) => r.state)).toEqual(['applied', 'none', 'owner-offline']);
  });

  it('shows Not delivered or unknown after a host replacement, never replays there, and keeps the 7-day window inside the receipt’s (check 28)', async () => {
    const clock = { skew: 0 };
    const { mac, open, store } = await setup(clock);
    // Killed before `transmitted` was saved (queued while offline), after it was saved, and right after the write.
    mac.close();
    const never = enqueue(mac, 'push', { refs: [] });
    await mac.openSession();
    blocked = true;
    const beforeWrite = enqueue(mac, 'push', { refs: [] });
    mac.onTransmit = (id, phase) => {
      if (id === beforeWrite.op.opId && phase === 'saved') throw new Error('killed before the write');
    };
    await expect(sendOp(mac, beforeWrite, 500)).rejects.toThrow('killed');
    const afterWrite = enqueue(mac, 'push', { refs: [] });
    mac.onTransmit = (id, phase) => {
      if (id === afterWrite.op.opId && phase === 'written') throw new Error('killed after the write');
    };
    await expect(sendOp(mac, afterWrite, 500)).rejects.toThrow('killed');
    blocked = false;
    mac.close();
    // The device re-pairs to another host identity.
    const replaced = generateSigningKeyPair().publicKey;
    expect(outboxStatus(mac.state, never.op.opId, Date.now(), replaced)).toBe('not-delivered');
    expect(outboxStatus(mac.state, beforeWrite.op.opId, Date.now(), replaced)).toBe('unknown');
    expect(outboxStatus(mac.state, afterWrite.op.opId, Date.now(), replaced)).toBe('unknown');
    const after = open();
    after.state.pinnedHostKey = replaced;
    await replayOutbox(Object.assign(after, { role: 'client' }), 500);
    expect(after.state.opsDone.map((d) => d.view)).toEqual(expect.arrayContaining(['not-delivered', 'unknown', 'unknown']));
    after.state.pinnedHostKey = stack.execKey();
    store.save(after.state);

    // The retention boundary: the host's receipts outlive the client's 7-day retry window by an hour.
    const late = open();
    await late.connect();
    await late.openSession();
    dropReplies = 1;
    const sent = await pushSecrets(late, [item('C')], { timeoutMs: 500 });
    clock.skew = 7 * DAY - 60_000;
    late.close();
    await resumeSession(late);
    expect(late.state.opsDone.find((d) => d.opId === sent.queued)?.view).toBe('applied');
    clock.skew = 0;
    dropReplies = 1;
    const expired = await pushSecrets(late, [item('D')], { timeoutMs: 500 });
    clock.skew = 7 * DAY + 1000;
    late.close();
    await resumeSession(late);
    expect(late.state.opsDone.find((d) => d.opId === expired.queued)).toMatchObject({ view: 'unknown' });
    expect(OUTBOX_TEXT.unknown).toBe('Unknown: check');
    const ask = (skew: number) => ((clock.skew = skew), late.request({ type: 'op-status', ops: [{ opId: expired.queued, owner: 'host' }] }, ['op-status']));
    expect(((await ask(7 * DAY + 59 * 60_000)).results as { state: string }[])[0]!.state).toBe('applied');
    expect(((await ask(7 * DAY + 61 * 60_000)).results as { state: string }[])[0]!.state).toBe('none');
  }, 20_000);

  it('reconciles a lost approval: the same signature within the boot, the receipt after a restart, and answer again only for none with the card open (check 29)', async () => {
    const { mac } = await setup();
    for (const id of ['lost-ack', 'never-arrived', 'applied-then-restart']) raiseCard(stack.host, consentCard(id));
    await mac.catchUp();
    // 1. The answer's acknowledgement is lost; the retransmit in the same boot returns the recorded outcome.
    dropReplies = 1;
    const first = await answerCard(mac, 'lost-ack', 'allow', { timeoutMs: 500 });
    expect(first.view).toBe('queued');
    const signed = structuredClone(mac.state.ops.find((o) => o.op.opId === first.opId)!.op.payload);
    mac.close();
    await resumeSession(mac);
    expect(mac.state.opsDone.find((d) => d.opId === first.opId)).toMatchObject({ view: 'applied', outcome: { decision: 'allow' } });
    expect(audits(stack, 'card-answered', 'lost-ack')).toHaveLength(1);
    // 2. Never reached the host; 3. applied, its reply lost. Then the host restarts.
    blocked = true;
    const never = await answerCard(mac, 'never-arrived', 'deny', { timeoutMs: 500 });
    blocked = false;
    mac.close();
    await mac.openSession();
    dropReplies = 1;
    const applied = await answerCard(mac, 'applied-then-restart', 'allow', { timeoutMs: 500 });
    expect(applied.view).toBe('queued');
    await stack.startHost();
    await until(() => stack.host.relayMerged, 5000, 'restarted');
    const opsBefore = mac.state.ops.length;
    mac.close();
    await resumeSession(mac);
    expect(mac.state.opsDone.find((d) => d.opId === never.opId)?.view).toBe('answer-again');
    expect(mac.state.opsDone.find((d) => d.opId === applied.opId)?.view).toBe('applied');
    expect(audits(stack, 'card-answered', 'never-arrived')).toEqual([]);
    // Nothing was signed again: no new approval, and the retried one kept its signature.
    expect(mac.state.ops.filter((o) => o.op.kind === 'approval')).toHaveLength(0);
    expect(opsBefore).toBe(2);
    expect(signed).toMatchObject({ payload: { askId: 'lost-ack' } });
  }, 20_000);
});

describe('the outbox holds no secrets (§18.3, T12k)', () => {
  let stack: CloudStack | null = null;
  let mitm: MitmRelay | null = null;
  const agents: MacCloudAgent[] = [];
  let dir = '';
  afterEach(async () => {
    for (const a of agents.splice(0)) a.stop();
    await mitm?.close();
    await stack?.close();
    stack = null;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  function hits(root: string, needles: string[]): string[] {
    const found: string[] = [];
    for (const name of readdirSync(root, { recursive: true }) as string[]) {
      let text = '';
      try {
        text = readFileSync(join(root, name), 'utf8');
      } catch {
        continue;
      }
      for (const n of needles) if (text.includes(n)) found.push(`${name}: ${n.slice(0, 8)}`);
    }
    return found;
  }

  const forms = (value: string) => [value, createHash('sha256').update(value).digest('hex'), createHash('sha256').update(value).digest('base64url')];

  it('keeps references only, rebuilds the push from the vault after a crash, and never resolves a changed secret (check 33, partial: the phone has no push in S1; its outbox holds only signed answers)', async () => {
    dir = mkdtempSync(join(tmpdir(), 'mac-outbox-'));
    stack = await startCloudStack();
    mitm = new MitmRelay(stack.relayUrl);
    await mitm.start();
    let blocked = false;
    mitm.rules = [({ dir: d, msg }) => (d === 'up' && blocked && msg.type === 'cloud_frame' ? 'drop' : undefined)];
    const s = stack;
    updateMacCloudState((st) => ({ ...st, relay: { deviceId: s.deviceId, relayUrl: s.relayUrl, origin: s.origin }, execKey: s.execKey(), ownerSecret: s.ownerSecret, ownerSecretState: 'set' }), dir);
    const agent = () => {
      const a = new MacCloudAgent({ relayUrl: mitm!.url, accountToken: s.macToken, dir, opTimeoutMs: 800 });
      agents.push(a);
      return a;
    };
    const first = canary();
    saveEnvironmentPatch({ CHECK33_KEY: first });
    let mac = agent();
    await mac.start();
    await until(() => mac.status().view.kind === 'approve', 5000, 'approve view');
    const id = mac.candidates().find((c) => c.key === 'CHECK33_KEY')!.id;
    expect((await mac.approve([id])).ok).toBe(true);

    // A changed value is queued while the relay is blocked; the desktop dies mid-send.
    const second = canary();
    saveEnvironmentPatch({ CHECK33_KEY: second });
    blocked = true;
    expect(await mac.syncSecrets()).toEqual([]);
    mac.stop();
    // An approved host is also told this Mac's default permission mode, which carries no secret.
    const queuedOps = () => (JSON.parse(readFileSync(join(dir, 'outbox.json'), 'utf8')) as { ops: { op: { opId: string; kind: string } }[] }).ops.map((o) => o.op);
    expect(queuedOps().map((op) => op.kind).filter((kind) => kind !== 'mac-defaults')).toEqual(['push']);
    expect(hits(dir, [...forms(first), ...forms(second)])).toEqual([]);
    // After restart the push is rebuilt from the vault and applied once.
    blocked = false;
    mac = agent();
    await mac.start();
    await until(() => s.host.store.vault().items.some((i) => i.value === second), 8000, 'rebuilt push applied');
    expect(s.host.store.audit().filter((e) => e.event === 'secret-pushed' && e.data.version === 2)).toHaveLength(1);

    // Two saves while a push is queued: its reference resolves to neither newer value.
    const third = canary();
    saveEnvironmentPatch({ CHECK33_KEY: third });
    blocked = true;
    await mac.syncSecrets();
    mac.stop();
    const queued = queuedOps().find((op) => op.kind === 'push')!.opId;
    saveEnvironmentPatch({ CHECK33_KEY: canary() });
    const latest = canary();
    saveEnvironmentPatch({ CHECK33_KEY: latest });
    blocked = false;
    mac = agent();
    await mac.start();
    await until(() => (JSON.parse(readFileSync(join(dir, 'outbox.json'), 'utf8')) as { opsDone: { opId: string }[] }).opsDone.some((d) => d.opId === queued), 8000, 'stale op settled');
    const done = (JSON.parse(readFileSync(join(dir, 'outbox.json'), 'utf8')) as { opsDone: { opId: string; view: string }[] }).opsDone.find((d) => d.opId === queued);
    expect(done?.view).toBe('stale');
    expect(OUTBOX_TEXT.stale).toBe('Changed since you approved; approve again');
    // The standing sync then pushes the newest value as a new operation; the old one never carried a newer value.
    await until(() => s.host.store.vault().items.some((i) => i.value === latest), 8000, 'newest value pushed under a new opId');
    expect(s.host.store.vault().items.some((i) => i.value === third)).toBe(false);
    expect(s.host.store.vault().receipts?.[queued]).toBeUndefined();
    expect(hits(dir, [...forms(third), ...forms(latest)])).toEqual([]);
    expect((readMacCloudState(dir).stack?.pushed as Record<string, unknown> | undefined)?.[id]).toMatchObject({ version: 3 });
  }, 40_000);
});
