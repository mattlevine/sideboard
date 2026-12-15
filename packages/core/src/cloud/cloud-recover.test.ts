import { existsSync, readFileSync, statSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { readRelayEvidence } from './cli/evidence.js';
import { adoptMachineByHand, bundlePath, recover, verifyEvidence, type RecoverStep } from './cli/recover.js';
import { appendLedger, emptyLedger, type Ledger } from './host-ledger.js';
import { generateSigningKeyPair } from './keys.js';
import { MacClientStore, readMacCloudState } from './mac-state.js';
import { until } from './testing/cloud-stack.js';
import { startCliStack, type CliStack } from './testing/cli-stack.js';
import { approveNewHost, lostHost, WS_APP } from './testing/recover-stack.js';

/**
 * S2 check 37: host-loss recovery, evidence first (docs/system/self-hosted-cloud.md
 * §18.5). The CLI against a real relay, a fake Fly whose host machines are
 * in-process cloud hosts and whose workspace machines are real
 * single-workspace hosts. No real Fly account.
 */

describe('S2 check 37: deploy --recover', () => {
  let stack: CliStack;
  afterEach(async () => {
    await stack?.close();
    stack = undefined as never;
  });

  it('verified: collects and writes the bundle before the Lock, re-adopts the inventory with transcripts intact, quarantines a planted machine, and the tombstone stays readable (S2 check 37, partial: a stopped old host’s volume is not read, because the exporter-only recovery machine is not built; and other devices’ checkpoints are not collected over the relay, so the person supplies them with --checkpoints, and without them nothing is adopted automatically)', async () => {
    stack = await startCliStack({ workspaceHosts: true });
    const lost = await lostHost(stack);
    const steps: RecoverStep[] = [];
    const device = new MacClientStore(stack.dir).load().device!;
    const evidence = () => readRelayEvidence({ relayUrl: stack.relayUrl, relayOrigin: stack.origin, deviceId: lost.oldDevice, accountToken: stack.macToken, key: device });
    let atPreserve: { bundle: boolean; relay: unknown } | null = null;
    const running = recover(stack.deps as never, {
      confirm: 'matt',
      waitForApprovalMs: 30_000,
      onStep: async (s) => {
        steps.push(s);
        if (s === 'preserved') atPreserve = { bundle: existsSync(bundlePath(stack.dir, lost.oldDevice)), relay: await evidence() };
      },
    });
    await until(() => steps.includes('fenced'), 20_000, 'fenced');
    const newAgent = await approveNewHost(stack);
    const result = await running;
    expect(steps).toEqual(['collected', 'verified', 'preserved', 'fenced', 'deployed', 'adopted']);
    // The bundle was on disk, 0600, at the step before the fence; the relay still had the live device then.
    expect(atPreserve).toMatchObject({ bundle: true, relay: { status: 'live' } });
    expect(statSync(result.bundle).mode & 0o777).toBe(0o600);
    const bundle = JSON.parse(readFileSync(result.bundle, 'utf8'));
    expect(bundle.verification.result).toBe('verified');
    expect(bundle.verification.checkpoints.every((c: { contained: boolean }) => c.contained === true)).toBe(true);
    expect(bundle.verification.inventory.map((i: { workspaceId: string }) => i.workspaceId)).toEqual([lost.workspaceId]);
    expect(JSON.stringify(bundle)).not.toMatch(/sbm_|FlyV1|SIDEBOARD_CLOUD_VAULT_KEY=/);
    // The bundle was written before the final Lock; the tombstone has the Lock.
    expect(bundle.log.some((e: { kind: string }) => e.kind === 'lock')).toBe(false);
    const tomb = await evidence();
    expect(tomb).toMatchObject({ status: 'tombstoned' });
    expect((tomb as { log: { kind: string }[] }).log.some((e) => e.kind === 'lock')).toBe(true);
    // A new identity; the inventory's machine re-adopted, the planted one quarantined.
    expect(readMacCloudState(stack.dir).execKey).not.toBe(lost.oldKey);
    expect(result.adopted).toEqual([lost.machineId]);
    expect(result.quarantined).toEqual([lost.plantedId]);
    expect((await stack.fly.getMachine(WS_APP, lost.plantedId))!.state).toBe('stopped');
    const handle = stack.hosts.at(-1)!;
    await until(() => handle.host.router.control(lost.machineId) !== null, 20_000, 'adopted machine connected to the new host');
    expect(handle.host.machines.byMachine(lost.plantedId)).toBeNull();
    const adoptedAudit = handle.host.store.audit().filter((e) => e.event === 'machine-adopted');
    expect(adoptedAudit.map((e) => e.data)).toEqual([expect.objectContaining({ machine: lost.machineId, result: 'verified', by: 'inventory' })]);
    // Transcripts intact, read through the new host.
    const record = await handle.pool!.workspaces.read(lost.workspaceId, 'chat-record', 'main');
    expect(JSON.stringify(record?.transcript)).toContain('did the work');
    // The operation queued for the old identity never reaches the new one.
    await until(() => new MacClientStore(stack.dir).load().opsDone.some((d) => d.opId === lost.queuedOp), 15_000, 'old op settled');
    const done = new MacClientStore(stack.dir).load().opsDone.find((d) => d.opId === lost.queuedOp)!;
    expect(['not-delivered', 'unknown']).toContain(done.view);
    expect(stack.wsHosts.get(lost.machineId)!.store.transcript('main').some((l) => l.text === 'after the loss')).toBe(false);
    newAgent.stop();
  }, 120_000);

  it('unavailable: nothing is re-adopted; every machine is quarantined; adopting one by hand is audited with the result (S2 check 37)', async () => {
    stack = await startCliStack({ workspaceHosts: true });
    const lost = await lostHost(stack);
    const steps: RecoverStep[] = [];
    // A phone attested a head no copy reaches, and there is no volume to read.
    const running = recover(stack.deps as never, { confirm: 'matt', waitForApprovalMs: 30_000, readVolumeLedger: async () => null, clients: [{ label: 'phone', ledgerHead: { seq: 999, head: 'beyond-every-copy' } }], onStep: (s) => void steps.push(s) });
    await until(() => steps.includes('fenced'), 20_000, 'fenced');
    const newAgent = await approveNewHost(stack);
    const result = await running;
    expect(result.verification.result).toBe('unavailable');
    expect(result.adopted).toEqual([]);
    expect(result.quarantined.sort()).toEqual([lost.machineId, lost.plantedId].sort());
    const handle = stack.hosts.at(-1)!;
    expect(handle.host.machines.all()).toEqual([]);
    await adoptMachineByHand(stack.deps, lost.machineId);
    const after = stack.hosts.at(-1)!;
    await until(() => after.host.router.control(lost.machineId) !== null, 20_000, 'adopted by hand');
    expect(after.host.store.audit().filter((e) => e.event === 'machine-adopted').map((e) => e.data)).toEqual([expect.objectContaining({ machine: lost.machineId, result: 'unavailable', by: 'person' })]);
    expect(after.host.machines.byMachine(lost.plantedId)).toBeNull();
    const record = await after.pool!.workspaces.read(lost.workspaceId, 'chat-record', 'main');
    expect(JSON.stringify(record?.transcript)).toContain('did the work');
    newAgent.stop();
  }, 120_000);
});

describe('S2 check 37: the verifier (step 2)', () => {
  const key = generateSigningKeyPair();
  const chain = (n: number, tag = 'a', from: Ledger = emptyLedger()) => {
    let l = from;
    for (let i = l.seq; i < n; i++) l = appendLedger(l, key.secretKey, 'machine', { op: 'create', workspace: `ws_${tag}${i}`, opId: `op${i}` }, 1000 + i);
    return l;
  };

  it('verified: one continuous chain containing every remembered checkpoint; its inventory is the re-adoption list (S2 check 37)', () => {
    const long = chain(5);
    const v = verifyEvidence(key.publicKey, [{ source: 'relay', raw: JSON.stringify(chain(3)) }, { source: 'volume', raw: long }], [{ source: 'this Mac', seq: 4, head: long.entries[3]!.hash }]);
    expect(v.result).toBe('verified');
    expect(v.seq).toBe(5);
    expect(v.inventory.map((i) => i.workspaceId)).toEqual(['ws_a0', 'ws_a1', 'ws_a2', 'ws_a3', 'ws_a4']);
  });

  it('diverged: two validly signed copies that differ at one seq, with the seq shown (S2 check 37)', () => {
    const base = chain(2);
    const v = verifyEvidence(key.publicKey, [{ source: 'relay', raw: chain(4, 'x', base) }, { source: 'volume', raw: chain(4, 'y', base) }], []);
    expect(v.result).toBe('diverged');
    expect(v.divergence).toEqual({ sources: ['relay', 'volume'], seq: 3 });
    expect(v.inventory).toEqual([]);
  });

  it('diverged: the longest chain that lacks a remembered (seq, head) is not verified, however long (S2 check 37)', () => {
    const base = chain(2);
    const remembered = chain(3, 'mine', base);
    const longer = chain(9, 'theirs', base);
    const v = verifyEvidence(key.publicKey, [{ source: 'relay', raw: longer }], [{ source: 'this Mac', seq: 3, head: remembered.head }]);
    expect(v.result).toBe('diverged');
    expect(v.inventory).toEqual([]);
  });

  it('unavailable: no copy reaches the attested head, or no copy at all; a forged copy does not count (S2 check 37)', () => {
    const short = chain(3);
    expect(verifyEvidence(key.publicKey, [{ source: 'relay', raw: short }], [{ source: 'phone', seq: 5, head: 'h' }]).result).toBe('unavailable');
    expect(verifyEvidence(key.publicKey, [{ source: 'relay', raw: null }, { source: 'volume', raw: null }], []).result).toBe('unavailable');
    const other = generateSigningKeyPair();
    const forged = appendLedger(emptyLedger(), other.secretKey, 'machine', { op: 'create', workspace: 'ws_f', opId: 'f' }, 1);
    const v = verifyEvidence(key.publicKey, [{ source: 'relay', raw: forged }], []);
    expect(v.result).toBe('unavailable');
    expect(v.sources[0]).toMatchObject({ valid: false });
  });
});
