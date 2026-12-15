import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { CloudClientSession } from './channel.js';
import { approveCloudHost, pushSecrets } from './client/client-flows.js';
import { cloudApprovalView } from './client/approval-view.js';
import { MemoryClientStore } from './client/client-state.js';
import { generateOwnerSecret, generateSigningKeyPair, pairingCode } from './keys.js';
import { canary, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { MitmRelay } from './testing/mitm-relay.js';
import { approveAsOwner } from './testing/flows.js';

function events(stack: CloudStack, event: string) {
  return stack.host.store.audit().filter((e) => e.event === event);
}

function item(id: string, value: string) {
  return { id, project: '/repo', name: id, kind: 'env' as const, version: 1, value, cloudOnly: true };
}

describe('S1 checks against a man-in-the-middle relay', () => {
  let stack: CloudStack;
  let mitm: MitmRelay;
  afterEach(async () => {
    await mitm?.close();
    await stack?.close();
  });

  async function setup() {
    stack = await startCloudStack();
    mitm = new MitmRelay(stack.relayUrl);
    await mitm.start();
  }

  it('refuses Approve on the deploying Mac when the relay substitutes the host key (check 1) (check 8, local half)', async () => {
    await setup();
    const fake = mitm.impersonateHost();
    const secret = canary();
    const mismatches: { relayCode: string; execCode: string }[] = [];
    const mac = stack.client({
      via: mitm.url,
      mode: 'owner',
      ownerSecret: stack.ownerSecret,
      execKey: stack.execKey(),
      onEvent: (e) => {
        if (e.kind === 'host-key-mismatch') mismatches.push(e);
      },
    });
    await mac.connect();
    await expect(mac.openSession()).rejects.toThrow('host key mismatch');
    // Even a click on Approve cannot bind: there is no owner session.
    await expect(approveCloudHost(mac, { ownerSecret: stack.ownerSecret, items: [item('k', secret)], onCommitted: () => {} })).rejects.toThrow();
    expect(mac.state.localAudit.map((r) => r.event)).toContain('host-key-mismatch');
    // The Needs you code (from the relay's key) differs from deploy's (from the exec key).
    expect(mismatches[0]!.relayCode).toBe(pairingCode(fake.publicKey));
    expect(mismatches[0]!.execCode).toBe(pairingCode(stack.execKey()));
    expect(mismatches[0]!.relayCode).not.toBe(mismatches[0]!.execCode);
    const macView = cloudApprovalView({ ownerBound: false, execKey: stack.execKey(), hasOwnerSecret: true, relayKey: fake.publicKey, mismatch: true });
    expect(macView.kind).toBe('mismatch');
    // A phone in the same run sees information only, with no Approve.
    const phoneView = cloudApprovalView({ ownerBound: false, execKey: null, hasOwnerSecret: false, relayKey: fake.publicKey, mismatch: false });
    expect(phoneView).toMatchObject({ kind: 'info', text: 'Your cloud host is waiting for approval on the Mac that deployed it' });
    // The MITM learned nothing: no owner proof, no canary.
    expect(mitm.conns[0]!.fakeAuth).toBeNull();
    expect(mitm.captureText()).not.toContain(secret);
    expect(mitm.captureText()).not.toContain(stack.ownerSecret);
    expect(stack.host.binding).toBe('fresh');
  });

  it('refuses a first-client handshake without the owner secret (check 2)', async () => {
    await setup();
    const attacker = stack.client({ via: mitm.url, mode: 'owner', ownerSecret: generateOwnerSecret(), execKey: stack.execKey() });
    await attacker.connect();
    await expect(attacker.openSession()).rejects.toThrow('owner proof rejected');
    expect(events(stack, 'handshake-refused').map((e) => e.data.reason)).toContain('owner proof rejected');
    expect(stack.host.binding).toBe('fresh');
    expect(stack.host.ledger.entries).toEqual(expect.not.arrayContaining([expect.objectContaining({ kind: 'owner-provisional' })]));
    expect(events(stack, 'op-refused')).toEqual([]);
  });

  it('rejects a replayed push frame within and across sessions (check 3)', async () => {
    await setup();
    const mac = stack.client({ via: mitm.url, mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey() });
    await mac.connect();
    await mac.openSession();
    await approveCloudHost(mac, { ownerSecret: stack.ownerSecret, items: [], onCommitted: () => {} });
    const conn = mitm.conns[0]!;
    const before = mitm.sealedUp(conn.id).length;
    await pushSecrets(mac, [item('A', canary())]);
    const pushFrame = mitm.sealedUp(conn.id)[before]!;
    expect(events(stack, 'secret-pushed')).toHaveLength(1);

    conn.send('up', JSON.stringify({ type: 'cloud_frame', frame: pushFrame }));
    await until(() => events(stack, 'session-closed').length > 0, 3000, 'session closed on replay');
    expect(events(stack, 'secret-pushed')).toHaveLength(1);

    const again = stack.client({ via: mitm.url, store: new MemoryClientStore(mac.state) });
    await again.connect();
    await again.openSession();
    const conn2 = mitm.conns[1]!;
    conn2.send('up', JSON.stringify({ type: 'cloud_frame', frame: pushFrame }));
    await until(() => events(stack, 'session-closed').length > 1, 3000, 'second session closed on replay');
    expect(events(stack, 'secret-pushed')).toHaveLength(1);
    expect(events(stack, 'session-closed').map((e) => e.data.reason)).toEqual([
      'a frame was out of order, replayed or forged',
      'a frame was out of order, replayed or forged',
    ]);
  });

  it('needs the enrolled private key every session (check 14)', async () => {
    await setup();
    const { mac } = await approveAsOwner(stack);
    const phoneStore = new MemoryClientStore({ pinnedHostKey: stack.execKey() });
    const phone = stack.client({ via: mitm.url, store: phoneStore, credentials: { sessionTokens: [stack.phoneSession] } });
    const { addClient } = await import('./client/client-flows.js');
    await addClient(mac, phone.device.publicKey, 'Phone');
    await phone.connect();
    await phone.openSession();
    const phoneConn = mitm.conns.find((c) => mitm.capture.some((r) => r.conn === c.id && r.text.includes(stack.phoneSession)))!;
    const captured = mitm.capture.filter((r) => r.conn === phoneConn.id && r.dir === 'up' && r.text.includes('cloud_frame'));
    const refusedBefore = events(stack, 'handshake-refused').length;

    // Replay the captured hello and auth on a new attachment with the phone's session token.
    const replay = new WebSocket(stack.relayUrl);
    await new Promise((r) => replay.on('open', r));
    replay.send(JSON.stringify({ type: 'cloud_attach', deviceId: stack.deviceId, sessionTokens: [stack.phoneSession] }));
    await new Promise((r) => setTimeout(r, 100));
    for (const row of captured.slice(0, 2)) replay.send(row.text);
    await until(() => events(stack, 'handshake-refused').length > refusedBefore, 3000, 'replayed handshake refused');

    // The session token without the private key: claim the phone's key, sign with another.
    const impostor = new CloudClientSession({
      clientSecretKey: generateSigningKeyPair().secretKey,
      clientPublicKey: phone.device.publicKey,
      mode: 'enrolled',
      acceptHostKey: () => true,
    });
    const sock = new WebSocket(stack.relayUrl);
    await new Promise((r) => sock.on('open', r));
    sock.on('message', (data) => {
      const msg = JSON.parse(String(data)) as { type: string; frame?: string };
      if (msg.type === 'cloud_frame') for (const step of impostor.receive(msg.frame!)) if (step.kind === 'send') sock.send(JSON.stringify({ type: 'cloud_frame', frame: step.frame }));
    });
    sock.send(JSON.stringify({ type: 'cloud_attach', deviceId: stack.deviceId, sessionTokens: [stack.phoneSession] }));
    await new Promise((r) => setTimeout(r, 100));
    sock.send(JSON.stringify({ type: 'cloud_frame', frame: impostor.start() }));
    await until(() => events(stack, 'handshake-refused').some((e) => e.data.reason === 'client signature did not verify'), 3000, 'impostor refused');
    expect(events(stack, 'client-session').filter((e) => e.data.client === phone.device.publicKey)).toHaveLength(1);

    // The same phone with its key opens a session.
    const again = stack.client({ store: new MemoryClientStore(phone.state), credentials: { sessionTokens: [stack.phoneSession] } });
    await again.connect();
    await expect(again.openSession()).resolves.toMatchObject({ type: 'welcome' });
    replay.close();
    sock.close();
  });

  it('closes the session when two frames are swapped, or one is dropped and re-inserted (check 15)', async () => {
    await setup();
    const mac = stack.client({ via: mitm.url, mode: 'owner', ownerSecret: stack.ownerSecret, execKey: stack.execKey() });
    await mac.connect();
    await mac.openSession();
    await approveCloudHost(mac, { ownerSecret: stack.ownerSecret, items: [], onCommitted: () => {} });

    let held: string | null = null;
    mitm.rules = [
      ({ dir, msg, text, conn }) => {
        if (dir !== 'up' || msg.type !== 'cloud_frame' || !String(msg.frame).includes('"t":"box"')) return;
        if (!held) {
          held = text;
          return 'drop';
        }
        conn.send('up', text);
        conn.send('up', held);
        mitm.rules = [];
        return 'drop';
      },
    ];
    // Each push stays queued (§18.3); the reason is the host closing the session, not a timeout.
    const first = pushSecrets(mac, [item('swap-1', canary())]).then((r) => r.reason);
    const second = pushSecrets(mac, [item('swap-2', canary())]).then((r) => r.reason);
    const swapped = await Promise.all([first, second]);
    // Closed by the host for the out-of-order frame, not merely timed out.
    for (const why of swapped) expect(why).toBe('a frame was out of order, replayed or forged');
    expect(events(stack, 'secret-pushed')).toHaveLength(0);

    const next = stack.client({ via: mitm.url, store: new MemoryClientStore(mac.state) });
    await next.connect();
    await next.openSession();
    let dropped: string | null = null;
    mitm.rules = [
      ({ dir, msg, text }) => {
        if (dir === 'up' && msg.type === 'cloud_frame' && String(msg.frame).includes('"t":"box"') && !dropped) {
          dropped = text;
          return 'drop';
        }
      },
    ];
    const a = pushSecrets(next, [item('drop-1', canary())]).then((r) => r.reason);
    const b = pushSecrets(next, [item('drop-2', canary())]).then((r) => r.reason);
    for (const why of await Promise.all([a, b])) expect(why).toBe('a frame was out of order, replayed or forged');
    mitm.conns[mitm.conns.length - 1]!.send('up', dropped!);
    await new Promise((r) => setTimeout(r, 150));
    expect(events(stack, 'secret-pushed')).toHaveLength(0);
  });

  it('runs no operation sent outside an authenticated session (check 18)', async () => {
    await setup();
    await approveAsOwner(stack);
    const ws = new WebSocket(mitm.url);
    const down: Record<string, unknown>[] = [];
    ws.on('message', (data) => down.push(JSON.parse(String(data))));
    await new Promise((r) => ws.on('open', r));
    const before = stack.host.store.audit().length;
    const ops = ['status', 'wake', 'revoke', 'push', 'create'];
    for (const op of ops) {
      // Each refusal closes the channel for good, so every probe attaches anew.
      const attachedBefore = down.filter((m) => m.type === 'cloud_attached').length;
      ws.send(JSON.stringify({ type: 'cloud_attach', deviceId: stack.deviceId, accountToken: stack.macToken }));
      await until(() => down.filter((m) => m.type === 'cloud_attached').length > attachedBefore, 3000, 'attached');
      ws.send(JSON.stringify({ type: 'cloud_frame', frame: JSON.stringify({ type: op, items: [item('x', canary())] }) }));
      await until(() => down.filter((m) => m.type === 'cloud_closed').length >= ops.indexOf(op) + 1, 3000, `${op} refused`);
    }
    const after = stack.host.store.audit().slice(before);
    expect(after.map((e) => e.event)).toEqual(ops.map(() => 'handshake-refused'));
    expect(after.every((e) => e.data.reason === 'expected a client hello')).toBe(true);
    // Nothing but closes came back down: no operation reached the host's handler.
    expect(down.filter((m) => m.type === 'cloud_frame')).toEqual([]);
    ws.close();
  });
});
