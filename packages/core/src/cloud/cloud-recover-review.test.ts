import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readRelayEvidence } from './cli/evidence.js';
import { bundlePath, recover, type RecoverStep } from './cli/recover.js';
import { LABELS } from './fly/fly-workspaces.js';
import { generateSigningKeyPair } from './keys.js';
import type { MacCloudAgent } from './mac-agent.js';
import { MacClientStore, readMacCloudState, updateMacCloudState } from './mac-state.js';
import { until } from './testing/cloud-stack.js';
import { startCliStack, type CliStack } from './testing/cli-stack.js';
import { approveNewHost, lostHost, plant, settle, WS_APP } from './testing/recover-stack.js';

/**
 * Regressions for the S2 stack review of S2d's recovery (§18.5), findings 1–7.
 * Each fails on the code before its fix. Same fixture as check 37
 * (cloud-recover.test.ts): a real relay, a fake Fly, in-process hosts.
 */

const spec = { project: '/a', repo: 'owner/repo', branch: 'main', title: 'After', harness: 'claude' as const };

describe('S2d review: recovery', { timeout: 180_000 }, () => {
  let stack: CliStack;
  const agents: MacCloudAgent[] = [];
  afterEach(async () => {
    for (const a of agents.splice(0)) a.stop();
    await stack?.close();
    stack = undefined as never;
  });

  /** Run recover, approving the new host as soon as the old one is fenced. */
  async function recoverWithApproval(opts: Partial<Parameters<typeof recover>[1]> = {}, approve = true) {
    const steps: RecoverStep[] = [];
    const running = recover(stack.deps as never, {
      confirm: 'matt',
      waitForApprovalMs: approve ? 30_000 : 1500,
      ...opts,
      onStep: async (s) => {
        steps.push(s);
        await opts.onStep?.(s);
      },
    });
    if (approve) {
      // Approve once fenced; the run may fail before that, which `running` reports.
      void (async () => {
        await until(() => steps.includes('fenced'), 60_000, 'fenced').catch(() => undefined);
        if (steps.includes('fenced')) agents.push(await approveNewHost(stack));
      })().catch(() => undefined);
    }
    return { running, steps };
  }

  it('1, 2, 3. adoption needs the Fly machine id from the verified inventory; every old token is revoked even with no saved id; nothing is admitted before step 6 ends', async () => {
    stack = await startCliStack({ workspaceHosts: true });
    let impostor = '';
    let realOp = '';
    const lost = await lostHost(stack, {
      beforeLoss: async (_agent, ids) => {
        realOp = (await stack.fly.getMachine(WS_APP, ids.machineId))!.metadata[LABELS.op]!;
        // Labels copied from the real workspace: only its machine id tells them apart.
        impostor = (await plant(stack, readMacCloudState(stack.dir).execKey!, { [LABELS.workspace]: ids.workspaceId, [LABELS.op]: realOp })).id;
      },
    });
    const oldTokens = stack.tokens.rows.filter((r) => r.app === WS_APP).map((r) => r.id);
    expect(oldTokens.length).toBeGreaterThan(0);
    // This Mac lost the saved token id.
    updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), flyToken: undefined } }), stack.dir);
    let createdDuring: { ok: boolean; reason?: string } | null = null;
    const { running } = await recoverWithApproval({
      onStep: async (s) => {
        if (s !== 'deployed') return;
        const agent = agents.at(-1)!;
        // The new host restarts while deploy finishes: ask until the answer is the pool's own, not a dropped session.
        for (let i = 0; i < 60; i++) {
          createdDuring = await agent.createWorkspace(spec);
          if (createdDuring.ok || !/reconnected|not connected|offline|waiting for one of your devices/.test(createdDuring.reason ?? '')) break;
          await new Promise((r) => setTimeout(r, 300));
        }
      },
    });
    const result = await running;
    // 3. Before step 6 finished, the new host admitted no create.
    expect(createdDuring).toMatchObject({ ok: false, reason: expect.stringMatching(/reconciling/) });
    expect(result.adopted).toEqual([lost.machineId]);
    expect(result.quarantined.sort()).toEqual([impostor, lost.plantedId].sort());
    // 2. Every token the old host could use is revoked, though this Mac had no id for it.
    for (const id of oldTokens) expect(stack.tokens.rows.find((r) => r.id === id)!.revoked).toBe(true);
    // 1. The adoption ledger entry keeps the create's opId.
    const handle = stack.hosts.at(-1)!;
    const adopt = handle.host.ledger.entries.filter((e) => e.kind === 'machine' && e.data.op === 'adopt');
    expect(adopt.map((e) => e.data)).toEqual([expect.objectContaining({ machine: lost.machineId, opId: realOp, result: 'verified' })]);
    expect(handle.host.machines.byMachine(impostor)).toBeNull();
    // After step 6 the pool admits again.
    await settle(stack, agents.at(-1)!);
    const after = await agents.at(-1)!.createWorkspace(spec);
    expect(after.ok ? 'created' : after.reason).toBe('created');
  });

  it('2, 7. a failed revoke stops before the Lock; the re-run resumes with the original, unchanged evidence', async () => {
    stack = await startCliStack({ workspaceHosts: true });
    const lost = await lostHost(stack);
    const revoke = stack.tokens.revokeToken.bind(stack.tokens);
    let fail = true;
    stack.tokens.revokeToken = async (id: string) => {
      if (fail) {
        fail = false;
        throw new Error('flyctl: 503 Service Unavailable');
      }
      return revoke(id);
    };
    const first = await recoverWithApproval();
    await expect(first.running).rejects.toThrow(/Recovery stopped before the Lock/);
    const key = new MacClientStore(stack.dir).load().device!;
    const evidence = () => readRelayEvidence({ relayUrl: stack.relayUrl, relayOrigin: stack.origin, deviceId: lost.oldDevice, accountToken: stack.macToken, key });
    expect(await evidence()).toMatchObject({ status: 'live' });
    const path = bundlePath(stack.dir, lost.oldDevice);
    const original = readFileSync(path, 'utf8');
    const mtime = statSync(path).mtimeMs;
    const second = await recoverWithApproval();
    const done = await second.running;
    expect(done).toMatchObject({ resumed: true, approved: true, adopted: [lost.machineId] });
    expect(second.steps).toEqual(['fenced', 'deployed', 'adopted']);
    expect(readFileSync(path, 'utf8')).toBe(original);
    expect(statSync(path).mtimeMs).toBe(mtime);
    const tomb = await evidence();
    expect(tomb).toMatchObject({ status: 'tombstoned' });
  });

  it('6. after an approval timeout, a re-run resumes at the deploy and adopts from the bundle, without collecting or fencing again', async () => {
    stack = await startCliStack({ workspaceHosts: true });
    const lost = await lostHost(stack);
    const first = await recoverWithApproval({}, false);
    expect(await first.running).toMatchObject({ approved: false, adopted: [] });
    const path = bundlePath(stack.dir, lost.oldDevice);
    const original = readFileSync(path, 'utf8');
    agents.push(await approveNewHost(stack));
    const second = await recoverWithApproval({}, false);
    expect(await second.running).toMatchObject({ resumed: true, approved: true, adopted: [lost.machineId] });
    expect(second.steps).toEqual(['deployed', 'adopted']);
    expect(readFileSync(path, 'utf8')).toBe(original);
    const key = new MacClientStore(stack.dir).load().device!;
    const tomb = await readRelayEvidence({ relayUrl: stack.relayUrl, relayOrigin: stack.origin, deviceId: lost.oldDevice, accountToken: stack.macToken, key });
    expect((tomb as { log: { kind: string }[] }).log.filter((e) => e.kind === 'lock')).toHaveLength(1);
  });

  it('5. a retried adoption leaves each machine’s token and its hash on the host matching', async () => {
    stack = await startCliStack({ workspaceHosts: true });
    const lost = await lostHost(stack);
    const replace = stack.fly.replaceMachineFiles.bind(stack.fly);
    let fail = true;
    stack.fly.replaceMachineFiles = async (app, id, files) => {
      if (fail) {
        fail = false;
        throw new Error('Fly POST machines: 504 timeout');
      }
      return replace(app, id, files);
    };
    const first = await recoverWithApproval();
    await expect(first.running).rejects.toThrow(/504/);
    const second = await recoverWithApproval({}, false);
    expect(await second.running).toMatchObject({ resumed: true, adopted: [lost.machineId] });
    // The machine runs on the retry's token, and the host knows that token's hash: it connects.
    await until(() => stack.hosts.at(-1)!.host.router.control(lost.machineId) !== null, 20_000, 'adopted machine connected');
    expect(stack.hosts.at(-1)!.host.store.audit().some((e) => e.event === 'adopt-token-replaced')).toBe(true);
  });

  it('4. with an enrolled device’s checkpoint not collected, nothing is verified, so nothing is adopted automatically', async () => {
    stack = await startCliStack({ workspaceHosts: true });
    const phone = generateSigningKeyPair();
    const lost = await lostHost(stack, { beforeLoss: async (agent) => void (await agent.enrollPhone(phone.publicKey, 'Phone')) });
    const { running } = await recoverWithApproval();
    const result = await running;
    expect(result.verification).toMatchObject({ result: 'unavailable', missingCheckpoints: [expect.stringMatching(/^Phone/)] });
    expect(result.adopted).toEqual([]);
    expect(result.quarantined).toContain(lost.machineId);
    // Supplying that device's checkpoint is what lets a chain be verified.
    const log = JSON.parse(readFileSync(bundlePath(stack.dir, lost.oldDevice), 'utf8')).log;
    const me = new MacClientStore(stack.dir).load().device!.publicKey;
    const { enrolledWithoutCheckpoint } = await import('./cli/recover-evidence.js');
    expect(enrolledWithoutCheckpoint(log, { host: lost.oldKey, bootstrapKey: null, me, collected: [phone.publicKey] })).toEqual([]);
  });
  it('follow-up 2. a workspaces app in another org or network is never touched: no host deleted, no token revoked', async () => {
    stack = await startCliStack({ workspaceHosts: true });
    await lostHost(stack);
    const wsApp = stack.fly.apps.get(WS_APP)!;
    Object.assign(wsApp, { org: 'someone-elses-org', network: 'someone-elses-net' });
    updateMacCloudState((s) => ({ ...s, stack: { ...(s.stack ?? {}), flyToken: undefined } }), stack.dir);
    const tokens = stack.tokens.rows.filter((r) => r.app === WS_APP && !r.revoked).map((r) => r.id);
    const { running } = await recoverWithApproval();
    await expect(running).rejects.toThrow(/not this stack’s/);
    expect(stack.fly.apps.has('matt-host')).toBe(true);
    for (const id of tokens) expect(stack.tokens.rows.find((r) => r.id === id)!.revoked).toBe(false);
  });

  it('follow-up 4. an old volume that exists but cannot be read makes the result unavailable: nothing is adopted automatically', async () => {
    stack = await startCliStack({ workspaceHosts: true });
    const lost = await lostHost(stack);
    // The old host machine is stopped: its volume is still there, but nothing reads it.
    for (const m of stack.fly.apps.get('matt-host')!.machines) m.state = 'stopped';
    const { running } = await recoverWithApproval();
    const result = await running;
    expect(result.verification).toMatchObject({ result: 'unavailable', volumeUnreadable: expect.stringMatching(/not running/) });
    expect(result.adopted).toEqual([]);
    expect(result.quarantined).toContain(lost.machineId);
  });

  it('follow-up 7. a bundle changed after it was written stops the recovery before it acts on it', async () => {
    stack = await startCliStack({ workspaceHosts: true });
    const lost = await lostHost(stack);
    const first = await recoverWithApproval({}, false);
    expect(await first.running).toMatchObject({ approved: false });
    // Someone edits the evidence: the planted machine "joins" the inventory.
    const path = bundlePath(stack.dir, lost.oldDevice);
    const bundle = JSON.parse(readFileSync(path, 'utf8'));
    bundle.verification.inventory.push({ workspaceId: 'ws_plantedplanted', opId: null, machines: [lost.plantedId] });
    writeFileSync(path, `${JSON.stringify(bundle, null, 2)}\n`);
    agents.push(await approveNewHost(stack));
    const second = await recoverWithApproval({}, false);
    await expect(second.running).rejects.toThrow(/changed after it was written/);
    expect(stack.hosts.at(-1)!.host.machines.all()).toEqual([]);
  });

  it('follow-up 7. the bundle is written once: a second write keeps the original evidence', async () => {
    const { writeBundleOnce } = await import('./cli/recover-evidence.js');
    const dir = mkdtempSync(join(tmpdir(), 'bundle-'));
    try {
      const path = join(dir, 'recovery', 'cloud-x.json');
      const make = (at: number) => ({ v: 1 as const, stack: 'matt', oldHost: { key: 'k', deviceId: 'cloud-x' }, at, verification: { result: 'verified' as const, seq: 1, head: 'h', inventory: [], sources: [], checkpoints: [], divergence: null }, log: [], ledgers: [] });
      const first = writeBundleOnce(path, make(1));
      const original = readFileSync(path, 'utf8');
      const second = writeBundleOnce(path, make(2));
      expect(first.created).toBe(true);
      expect(second).toEqual({ hash: first.hash, created: false });
      expect(readFileSync(path, 'utf8')).toBe(original);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
  it('third pass 2. a volume read whose ledger is truncated is invalid evidence: unavailable, nothing adopted automatically', async () => {
    stack = await startCliStack({ workspaceHosts: true });
    const lost = await lostHost(stack);
    const ledger = readFileSync(join(stack.dir, '..', 'fly-volumes', 'matt-host', 'ledger.json'), 'utf8');
    const { running } = await recoverWithApproval({ readVolumeLedger: async () => ledger.slice(0, ledger.length - 40) });
    const result = await running;
    expect(result.verification).toMatchObject({ result: 'unavailable', unusableEvidence: [expect.stringMatching(/^volume: /)] });
    expect(result.verification.sources.find((x) => x.source === 'volume')).toMatchObject({ state: 'invalid' });
    expect(result.adopted).toEqual([]);
    expect(result.quarantined).toContain(lost.machineId);
  });

  it('third pass 2. every evidence state but ok and absent fails closed: never verified', async () => {
    const { verifyEvidence } = await import('./cli/recover-evidence.js');
    const { appendLedger, emptyLedger } = await import('./host-ledger.js');
    const { generateSigningKeyPair: keys } = await import('./keys.js');
    const key = keys();
    let chain = emptyLedger();
    for (let i = 0; i < 3; i++) chain = appendLedger(chain, key.secretKey, 'machine', { op: 'create', workspace: `ws_aaaaaaaa${i}`, opId: `op${i}` }, i + 1);
    const other = appendLedger(emptyLedger(), keys().secretKey, 'machine', { op: 'create', workspace: 'ws_bbbbbbbbb', opId: 'x' }, 1);
    const relay = { source: 'relay', raw: JSON.stringify(chain) };
    expect(verifyEvidence(key.publicKey, [relay, { source: 'volume', raw: null }], []).result).toBe('verified');
    for (const volume of [
      { source: 'volume', raw: JSON.stringify(chain).slice(0, -10) }, // truncated
      { source: 'volume', raw: other }, // signed by another key
      { source: 'volume', raw: { v: 1, entries: 'nope' } }, // not a ledger
      { source: 'volume', raw: null, unreadable: 'exec failed' }, // exists, not read
    ]) {
      const v = verifyEvidence(key.publicKey, [relay, volume], []);
      expect(v.result).toBe('unavailable');
      expect(v.inventory).toEqual([]);
      expect(v.unusableEvidence?.[0]).toMatch(/^volume: /);
    }
  });
});
