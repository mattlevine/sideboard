import { lockCloud } from '../client/client-flows.js';
import { CloudClient } from '../client/cloud-client.js';
import { emptyClientState } from '../client/client-state.js';
import { openNodeSocket } from '../client/node-socket.js';
import { hostAppName, STACK_LABEL } from '../fly/fly-api.js';
import { workspacesAppName } from '../fly/fly-workspaces.js';
import { ADOPT_ENV, type AdoptList } from '../host/pool-adopt.js';
import { macCloudDir, MacClientStore, readMacCloudState, updateMacCloudState, type MacCloudState } from '../mac-state.js';
import type { LogEntry } from '../revocation-log.js';
import type { StackConfig } from '../stack-config.js';
import { checkRelay, deploy, requireConfig, type CloudCliDeps } from './deploy.js';
import { readRelayEvidence } from './evidence.js';
import { adoptFromBundle, adoptOneByHand, assertStackApp } from './recover-adopt.js';
import { bundlePath, enrolledWithoutCheckpoint, mergeLogs, readBundle, readVerifiedBundle, verifyEvidence, writeBundleOnce, type ClientCopy, type EvidenceCopy, type RecoveryBundle, type Verification } from './recover-evidence.js';
import { activeRecovery, lastRecovery, pointAt, progressPathFor, saveProgress, type RecoveryProgress } from './recover-progress.js';
import type { FlyTokens } from './workspaces.js';

export { bundlePath, inventoryOf, verifyEvidence, type ClientCopy, type RecoveryBundle, type Verification } from './recover-evidence.js';

/**
 * `sideboard cloud deploy --recover` (docs/system/self-hosted-cloud.md §18.5):
 * a recovery cutover after the cloud host is lost. Human-only, under the
 * person's Fly login, in this order, evidence first, and resumable: each step
 * is recorded when it finishes (recover-progress.ts), and a re-run continues
 * from there with the original bundle.
 *
 * 1. Collect every copy of the old host's ledger chain: the relay's
 *    (`cloud_evidence`), this Mac's, any other client's (`--checkpoints`), and
 *    the old volume's when the old host machine still answers exec.
 * 2. Verify: one chain signed by the old identity key this Mac pinned,
 *    containing every checkpoint a client remembers, with every enrolled
 *    device's checkpoint collected; else `unavailable` or `diverged`.
 * 3. Write the bundle (no secrets), once: `recovery/<old device id>.json`, 0600.
 * 4. Fence: delete the old host app; revoke every workspaces-app token and
 *    confirm none is left (stop otherwise); sign the final `lock` (the relay
 *    forgets the device into a tombstone); reset this Mac's client state for
 *    the old identity. Outbox operations stay, settled as "Not delivered" or
 *    `unknown`, never replayed to the new identity (§18.3).
 * 5. Deploy a new host, booted with its adoption pending: its pool admits
 *    nothing until step 6 finishes.
 * 6. Re-adopt (recover-adopt.ts).
 */

export type RecoverDeps = CloudCliDeps & { tokens: FlyTokens; resolveWorkspaceImage: (release: string) => Promise<string> };

export type RecoverStep = 'collected' | 'verified' | 'preserved' | 'fenced' | 'deployed' | 'adopted';

type RecoverOpts = { confirm: string; clients?: ClientCopy[]; readVolumeLedger?: () => Promise<string | null>; waitForApprovalMs?: number; lockWaitMs?: number; onStep?: (step: RecoverStep) => void | Promise<void> };

/** The reset of this Mac's client state for the old identity: the device key, counter, local audit and outbox stay. */
function forgetOldIdentity(s: MacCloudState, progress: RecoveryProgress, at: number): MacCloudState {
  const { device: _d, ...fresh } = emptyClientState();
  return {
    v: 1,
    ...(s.name ? { name: s.name } : {}),
    // As after destroy: nothing of the old stack's resources or secrets versions carries over.
    stack: { recovery: { progress: progress.path } },
    client: { ...fresh, counter: s.client.counter, localAudit: [...s.client.localAudit, { time: at, event: 'recovered', data: { bundle: progress.bundle, result: progress.result } }], ops: s.client.ops, opsDone: s.client.opsDone },
  };
}

/** Steps 1–3: collect, verify, preserve. Returns the progress, pointed at from this Mac's state. */
async function collect(deps: RecoverDeps, config: StackConfig, dir: string, opts: RecoverOpts): Promise<RecoveryProgress> {
  const now = deps.now ?? Date.now;
  const state = readMacCloudState(dir);
  const oldKey = state.execKey ?? state.client.pinnedHostKey;
  const deviceId = state.relay?.deviceId;
  if (!oldKey || !deviceId) throw new Error('This Mac never pinned a cloud host: there is nothing to recover. Run sideboard cloud deploy.');
  const device = new MacClientStore(dir).load().device;
  if (!device) throw new Error('This Mac has no enrolled key to read the relay’s copies with.');
  const copies: EvidenceCopy[] = [];
  const evidence = await readRelayEvidence({ relayUrl: deps.relay.relayUrl, relayOrigin: deps.relay.origin, deviceId, accountToken: deps.relay.accountToken, key: device });
  // A relay read that failed is unreadable evidence, not "no copy": it fails closed like any other.
  copies.push('error' in evidence ? { source: 'relay', raw: null, unreadable: `the relay's evidence read failed (${evidence.error})` } : { source: 'relay', raw: evidence.ledger });
  if ('error' in evidence) deps.out(`The relay did not return its copies (${evidence.error}).`);
  const hostApp = hostAppName(config.name);
  // The old volume's copy. A volume that exists but cannot be read is missing evidence, not "no copy" (S2d review 4).
  const volume: { raw: string | null; unreadable?: string } = opts.readVolumeLedger
    ? { raw: await opts.readVolumeLedger() }
    : await (async () => {
        if (!(await deps.fly.getApp(hostApp)) || (await deps.fly.listVolumes(hostApp)).length === 0) return { raw: null };
        const m = (await deps.fly.listMachines(hostApp)).find((x) => x.metadata[STACK_LABEL] === config.name && x.state === 'started');
        if (!m) return { raw: null, unreadable: 'the old host machine is not running; its volume is read only through it (the exporter machine is not built)' };
        const r = await deps.fly.exec(hostApp, m.id, ['cat', '/data/ledger.json']).catch((err: unknown) => ({ exitCode: -1, stdout: '', stderr: String(err) }));
        return r.exitCode === 0 ? { raw: r.stdout } : { raw: null, unreadable: `reading it through exec failed (${(r.stderr || `exit ${r.exitCode}`).slice(0, 120)})` };
      })();
  copies.push({ source: 'volume', raw: volume.raw, ...(volume.unreadable ? { unreadable: volume.unreadable } : {}) });
  const clients = opts.clients ?? [];
  for (const c of clients) if (c.ledger !== undefined) copies.push({ source: `client:${c.label}`, raw: c.ledger });
  const checkpoints = [
    ...(state.client.ledgerHead ? [{ source: 'this Mac', ...state.client.ledgerHead }] : []),
    ...clients.flatMap((c) => (c.ledgerHead ? [{ source: `client:${c.label}`, ...c.ledgerHead }] : [])),
  ];
  await opts.onStep?.('collected');

  const { ledgers, ...checked } = verifyEvidence(oldKey, copies, checkpoints);
  const log = mergeLogs('error' in evidence ? [] : (evidence.log as LogEntry[]), state.client.log, ...clients.map((c) => c.log));
  // Every enrolled device's checkpoint, or no automatic adoption (S2d review 4).
  const missing = enrolledWithoutCheckpoint(log, { host: oldKey, bootstrapKey: state.client.bootstrapKey, me: device.publicKey, collected: clients.flatMap((c) => (c.device && c.ledgerHead ? [c.device] : [])) });
  let verification: Verification = checked.result === 'verified' && missing.length > 0 ? { ...checked, result: 'unavailable', inventory: [], missingCheckpoints: missing } : checked;
  if (volume.unreadable) verification = { ...verification, volumeUnreadable: volume.unreadable };
  if (verification.unusableEvidence) deps.out(`Evidence that exists but cannot be used: ${verification.unusableEvidence.join('; ')}. Nothing is re-adopted automatically; adopt machines by hand.`);
  deps.out(`Recovery evidence: ${verification.result} (chain to seq ${verification.seq}; ${verification.sources.map((s) => `${s.source} ${s.valid ? `seq ${s.seq}` : (s.note ?? 'invalid')}`).join(', ')}).`);
  if (verification.divergence) deps.out(`Diverged: ${verification.divergence.sources.join(' and ')} differ at seq ${verification.divergence.seq}. Nothing is re-adopted automatically.`);
  if (verification.missingCheckpoints) deps.out(`No ledger checkpoint from ${verification.missingCheckpoints.join(', ')}: nothing is re-adopted automatically. Export each device's checkpoint and pass --checkpoints <file>, or adopt machines by hand.`);
  await opts.onStep?.('verified');

  const path = bundlePath(dir, deviceId);
  const bundle: RecoveryBundle = { v: 1, stack: config.name, oldHost: { key: oldKey, deviceId }, at: now(), verification, log, ledgers };
  const written = writeBundleOnce(path, bundle);
  // A bundle from an earlier run of this recovery is the evidence: its result stands.
  const result = written.created ? verification.result : readBundle(path).bundle.verification.result;
  const progress: RecoveryProgress = { v: 1, path: progressPathFor(path), deviceId, oldKey, bundle: path, bundleHash: written.hash, result, steps: { preserved: now() } };
  saveProgress(progress);
  pointAt(dir, progress);
  deps.out(written.created ? `Wrote the recovery bundle to ${path}.` : `Kept the original recovery bundle at ${path}.`);
  await opts.onStep?.('preserved');
  return progress;
}

/** Step 4. Each part can run again; the step is recorded only when all of it is done. */
async function fence(deps: RecoverDeps, config: StackConfig, dir: string, progress: RecoveryProgress, opts: RecoverOpts): Promise<void> {
  // Both apps are checked as this stack's before anything is deleted or revoked (S2d review 2).
  const hostApp = hostAppName(config.name);
  const wsApp = workspacesAppName(config.name);
  const hostExists = await assertStackApp(deps, config, hostApp);
  const wsExists = await assertStackApp(deps, config, wsApp);
  if (hostExists) {
    await deps.fly.deleteApp(hostApp);
    for (let i = 0; (await deps.fly.getApp(hostApp)) !== null; i++) {
      if (i >= 60) throw new Error(`Fly is still deleting ${hostApp}. Run sideboard cloud deploy --recover again.`);
      await (deps.sleep ?? ((t: number) => new Promise((r) => setTimeout(r, t))))(1000);
    }
  }
  // Every workspaces-app token: the one this Mac saved and every one Fly lists (the saved id may be missing). Confirmed, or stop.
  if (wsExists) {
    const saved = (readMacCloudState(dir).stack?.flyToken as { id?: string } | undefined)?.id;
    const stop = (what: string, err: unknown) => new Error(`${what} (${err instanceof Error ? err.message : String(err)}). Recovery stopped before the Lock; the bundle is kept. Run sideboard cloud deploy --recover again.`);
    let listed: { id: string }[];
    try {
      listed = await deps.tokens.listTokens(wsApp);
    } catch (err) {
      throw stop(`Could not list the ${wsApp} tokens to revoke them`, err);
    }
    for (const id of new Set([...(saved ? [saved] : []), ...listed.map((t) => t.id)])) {
      try {
        await deps.tokens.revokeToken(id);
      } catch (err) {
        throw stop(`Could not revoke the ${wsApp} token ${id}`, err);
      }
    }
    const left = await deps.tokens.listTokens(wsApp).catch((err: unknown) => {
      throw stop(`Could not confirm the ${wsApp} tokens are revoked`, err);
    });
    if (left.length > 0) throw stop(`Fly still lists ${left.length} ${wsApp} token(s) after revoking`, left.map((t) => t.id).join(', '));
  }
  // The final Lock, unless the relay already forgot the device (a re-run after it did).
  const key = new MacClientStore(dir).load().device;
  const before = key ? await readRelayEvidence({ relayUrl: deps.relay.relayUrl, relayOrigin: deps.relay.origin, deviceId: progress.deviceId, accountToken: deps.relay.accountToken, key }) : null;
  if (!(before && !('error' in before) && before.status === 'tombstoned')) {
    const client = new CloudClient({ relayUrl: deps.relay.relayUrl, deviceId: progress.deviceId, credentials: { accountToken: deps.relay.accountToken }, store: new MacClientStore(dir), openSocket: openNodeSocket, mode: 'enrolled', execKey: progress.oldKey });
    try {
      await client.connect().catch(() => undefined);
      const locked = await lockCloud(client, { hostWaitMs: opts.lockWaitMs ?? 1500 });
      if (!locked.relayDisconnect) throw new Error('The relay did not forget the old cloud device. Run sideboard cloud deploy --recover again; the bundle is kept.');
    } finally {
      client.close();
    }
  }
  updateMacCloudState((s) => forgetOldIdentity(s, progress, (deps.now ?? Date.now)()), dir);
  deps.out('Fenced the old host: its app is gone, its workspaces-app tokens revoked, and this Mac signed the final Lock.');
}

export async function recover(
  deps: RecoverDeps,
  opts: RecoverOpts,
): Promise<{ bundle: string; verification: Verification; approved: boolean; adopted: string[]; quarantined: string[]; resumed: boolean }> {
  const config = requireConfig(deps);
  refuseOnSprites(config);
  if (opts.confirm !== config.name) throw new Error(`Type the stack name (${config.name}) to recover it.`);
  await checkRelay(deps);
  const dir = deps.dir ?? macCloudDir();
  const now = deps.now ?? Date.now;
  const resumed = activeRecovery(dir);
  if (resumed) deps.out(`Resuming the recovery of ${resumed.deviceId} (${Object.keys(resumed.steps).join(', ')} done), with the original evidence.`);
  const progress = resumed ?? (await collect(deps, config, dir, opts));
  const verification = readVerifiedBundle(progress).verification;
  const mark = async (step: 'fenced' | 'deployed' | 'adopted') => {
    progress.steps[step] = now();
    saveProgress(progress);
    await opts.onStep?.(step);
  };

  if (!progress.steps.fenced) {
    await fence(deps, config, dir, progress, opts);
    await mark('fenced');
  }
  if (!progress.steps.deployed) {
    // Booted with its adoption pending: the new host's pool admits nothing until step 6 finishes (S2d review 3).
    const pending: AdoptList = { result: progress.result, bundleHash: progress.bundleHash, machines: [], pending: true };
    const deployed = await deploy(deps, { workspaces: true, hostEnv: { [ADOPT_ENV]: JSON.stringify(pending) }, ...(opts.waitForApprovalMs !== undefined ? { waitForApprovalMs: opts.waitForApprovalMs } : {}) });
    if (!deployed.approved) {
      deps.out('Approve the new cloud host on this Mac, then run sideboard cloud deploy --recover again to finish (it resumes here).');
      return { bundle: progress.bundle, verification, approved: false, adopted: [], quarantined: [], resumed: Boolean(resumed) };
    }
    await mark('deployed');
  }
  const done = await adoptFromBundle(deps, progress);
  await mark('adopted');
  return { bundle: progress.bundle, verification, approved: true, ...done, resumed: Boolean(resumed) };
}

/**
 * `--recover` is §18.5's Machines procedure: it fences the old host's Fly
 * tokens and re-adopts machines from a verified inventory of Fly labels. A
 * Sprites stack has neither: its credential is the Sprites stack root, and its
 * workspaces are rekeyed per boot (§21.3). Run there, it would deploy a new
 * host while the old root (and every token the lost host held) stayed live,
 * and the Sprites pool would ignore the pending adoption. So it refuses, before
 * any relay, Fly or Sprites call (review blocker 5, §21.22). On Sprites a lost
 * host is: Lock from the Mac (revokes the root), `destroy`, then `deploy --workspaces`;
 * workspaces re-clone their pushed branches (S2-13), and a checkpoint is
 * recovered from the Mac (S4-16).
 */
function refuseOnSprites(config: StackConfig): void {
  if (config.workspaces.provider === 'sprites') {
    throw new Error('deploy --recover is not available for cloud workspaces on Sprites. Lock your cloud from this Mac (it revokes the Sprites stack root), run sideboard cloud destroy, then deploy again (sideboard cloud deploy --workspaces); workspaces re-clone their pushed branches. Nothing was changed.');
  }
}

/** `--recover --adopt <machine>`: one quarantined machine, by hand, audited with the recovery's result. */
export async function adoptMachineByHand(deps: CloudCliDeps, machineId: string): Promise<void> {
  refuseOnSprites(requireConfig(deps));
  const progress = lastRecovery(deps.dir ?? macCloudDir());
  if (!progress) throw new Error('No recovery on this Mac. Run sideboard cloud deploy --recover first.');
  await adoptOneByHand(deps, progress, machineId);
}
