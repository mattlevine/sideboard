import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { lockCloud } from '../client/client-flows.js';
import { CloudClient } from '../client/cloud-client.js';
import { emptyClientState } from '../client/client-state.js';
import { openNodeSocket } from '../client/node-socket.js';
import { sha256B64url, utf8 } from '../encoding.js';
import { hostAppName, stackNetworkName, STACK_LABEL } from '../fly/fly-api.js';
import { LABELS, workspacesAppName, type WorkspaceFlyApi } from '../fly/fly-workspaces.js';
import { ledgerFind, ledgerHasHead, mergeLedgers, verifyLedger, type Ledger } from '../host-ledger.js';
import { newMachineToken } from '../host/launch-bearers.js';
import { ADOPT_ENV, parseAdoptEnv, type AdoptEntry, type AdoptList, type RecoveryResult } from '../host/pool-adopt.js';
import { macCloudDir, MacClientStore, readMacCloudState, updateMacCloudState, type MacCloudState } from '../mac-state.js';
import type { LogEntry } from '../revocation-log.js';
import { WORKSPACE_PATHS } from '../workspace/wire.js';
import { checkRelay, deploy, requireConfig, type CloudCliDeps } from './deploy.js';
import { readRelayEvidence } from './evidence.js';
import type { FlyTokens } from './workspaces.js';

/**
 * `sideboard cloud deploy --recover` (docs/system/self-hosted-cloud.md §18.5):
 * a recovery cutover after the cloud host is lost. Human-only, under the
 * person's Fly login, in this order, and evidence first:
 *
 * 1. Collect every copy of the old host's revocation log and ledger chain:
 *    the relay's (`cloud_evidence`), this Mac's and any other client's, and
 *    the old volume's when the old host machine still answers exec.
 * 2. Verify: one chain signed by the old identity key this Mac pinned,
 *    containing every checkpoint a client remembers. `verified`,
 *    `unavailable` or `diverged`.
 * 3. Write the bundle (no secrets) to `recovery/<old device id>.json`, 0600,
 *    before anything below.
 * 4. Fence: delete the old host app (its machine and volume), revoke the old
 *    workspaces-app token, sign the final `lock` (the relay forgets the
 *    device into a tombstone, freeing its edge name), and reset this Mac's
 *    client state for the old identity. Outbox operations stay: the client
 *    settles them as "Not delivered" or `unknown`, never replaying them to
 *    the new identity (§18.3).
 * 5. Deploy a new host (a new identity, a new pairing; the person approves).
 * 6. Re-adopt: only a verified chain adopts, and only machines in its
 *    inventory whose labels match; every other machine is quarantined
 *    (stopped, listed). {@link adoptMachineByHand} adopts one machine at a
 *    time after any result, audited with it.
 */

export type RecoverDeps = CloudCliDeps & { tokens: FlyTokens; resolveWorkspaceImage: (release: string) => Promise<string> };

/** Another client's copy, as it exports it: the ledger head it remembers, and optionally its log and a chain. */
export type ClientCopy = { label: string; ledgerHead: { seq: number; head: string } | null; log?: LogEntry[]; ledger?: unknown };

export type RecoverStep = 'collected' | 'verified' | 'preserved' | 'fenced' | 'deployed' | 'adopted';

export type Verification = {
  result: RecoveryResult;
  seq: number;
  head: string | null;
  /** `verified` only: the workspaces the chain says this stack created and did not remove. */
  inventory: { workspaceId: string; opId: string | null }[];
  sources: { source: string; seq: number | null; valid: boolean; note?: string }[];
  checkpoints: { source: string; seq: number; head: string; contained: boolean | null }[];
  divergence: { sources: [string, string]; seq: number } | null;
};

export type RecoveryBundle = {
  v: 1;
  stack: string;
  oldHost: { key: string; deviceId: string };
  at: number;
  verification: Verification;
  log: LogEntry[];
  /** Every valid chain by source (one when verified). */
  ledgers: { source: string; ledger: Ledger }[];
  adoption?: { at: number; adopted: string[]; quarantined: string[]; byHand: string[] };
};

export const bundlePath = (dir: string, deviceId: string) => join(dir, 'recovery', `${deviceId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);

function writeBundle(path: string, bundle: RecoveryBundle): string {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const body = `${JSON.stringify(bundle, null, 2)}\n`;
  writeFileSync(path, body, { mode: 0o600 });
  chmodSync(path, 0o600);
  return sha256B64url(utf8(body));
}

function firstDifference(a: Ledger, b: Ledger): number {
  const n = Math.min(a.seq, b.seq);
  for (let i = 0; i < n; i++) if (a.entries[i]!.hash !== b.entries[i]!.hash) return i + 1;
  return n + 1;
}

/** The workspaces a chain says exist: `machine` creates, less any removal. */
export function inventoryOf(ledger: Ledger): { workspaceId: string; opId: string | null }[] {
  const out = new Map<string, string | null>();
  for (const e of ledgerFind(ledger, 'machine')) {
    const ws = String(e.data.workspace ?? '');
    if (!ws) continue;
    if (e.data.op === 'create' || e.data.op === 'adopt') out.set(ws, typeof e.data.opId === 'string' ? e.data.opId : (out.get(ws) ?? null));
    if (e.data.op === 'destroy' || e.data.op === 'archive') out.delete(ws);
  }
  return [...out].map(([workspaceId, opId]) => ({ workspaceId, opId }));
}

/**
 * Step 2. Every copy must verify against the old key; valid copies must not
 * diverge; the chain must reach and contain every remembered checkpoint.
 */
export function verifyEvidence(oldKey: string, copies: { source: string; raw: unknown }[], checkpoints: { source: string; seq: number; head: string }[]): Verification & { ledgers: { source: string; ledger: Ledger }[] } {
  const sources: Verification['sources'] = [];
  const valid: { source: string; ledger: Ledger }[] = [];
  for (const c of copies) {
    if (c.raw === null || c.raw === undefined) {
      sources.push({ source: c.source, seq: null, valid: false, note: 'no copy' });
      continue;
    }
    let parsed: unknown = c.raw;
    try {
      if (typeof c.raw === 'string') parsed = JSON.parse(c.raw);
    } catch {
      parsed = null;
    }
    const ledger = verifyLedger(parsed, oldKey);
    sources.push({ source: c.source, seq: ledger?.seq ?? null, valid: Boolean(ledger), ...(ledger ? {} : { note: 'not a chain signed by the old host key' }) });
    if (ledger) valid.push({ source: c.source, ledger });
  }
  const base = { sources, ledgers: valid };
  let chain: { source: string; ledger: Ledger } | null = null;
  for (const v of valid) {
    if (!chain) {
      chain = v;
      continue;
    }
    const merged = mergeLedgers(chain.ledger, v.ledger);
    if (merged === 'diverged') {
      const checks = checkpoints.map((c) => ({ ...c, contained: null }));
      return { ...base, result: 'diverged', seq: chain.ledger.seq, head: null, inventory: [], checkpoints: checks, divergence: { sources: [chain.source, v.source], seq: firstDifference(chain.ledger, v.ledger) } };
    }
    chain = merged === v.ledger ? v : chain;
  }
  const checks: Verification['checkpoints'] = checkpoints.map((c) => ({ ...c, contained: chain && chain.ledger.seq >= c.seq ? ledgerHasHead(chain.ledger, c) : null }));
  if (!chain) return { ...base, result: 'unavailable', seq: 0, head: null, inventory: [], checkpoints: checks, divergence: null };
  // A longer chain without a remembered (seq, head) is diverged, however long it is.
  const conflict = checks.find((c) => c.contained === false);
  if (conflict) return { ...base, result: 'diverged', seq: chain.ledger.seq, head: chain.ledger.head, inventory: [], checkpoints: checks, divergence: { sources: [chain.source, conflict.source], seq: conflict.seq } };
  // No chain reaches the newest head a client attested.
  if (checks.some((c) => c.contained === null)) return { ...base, result: 'unavailable', seq: chain.ledger.seq, head: chain.ledger.head, inventory: [], checkpoints: checks, divergence: null };
  return { ...base, ledgers: [chain], result: 'verified', seq: chain.ledger.seq, head: chain.ledger.head, inventory: inventoryOf(chain.ledger), checkpoints: checks, divergence: null };
}

function mergeLogs(...logs: (LogEntry[] | undefined)[]): LogEntry[] {
  const byId = new Map<string, LogEntry>();
  for (const log of logs) for (const e of log ?? []) if (e && typeof e.id === 'string' && !byId.has(e.id)) byId.set(e.id, e);
  return [...byId.values()];
}

function workspaceFly(deps: CloudCliDeps): WorkspaceFlyApi {
  const fly = deps.fly as unknown as Partial<WorkspaceFlyApi>;
  if (typeof fly.replaceMachineFiles !== 'function' || typeof fly.stopMachine !== 'function') throw new Error('This Fly client cannot manage workspace machines.');
  return fly as WorkspaceFlyApi;
}

/** The reset of this Mac's client state for the old identity: the device key, counter, local audit and outbox stay. */
function forgetOldIdentity(s: MacCloudState, bundle: string, result: RecoveryResult, at: number): MacCloudState {
  const { device: _d, ...fresh } = emptyClientState();
  return {
    v: 1,
    ...(s.name ? { name: s.name } : {}),
    // As after destroy: nothing of the old stack's resources or secrets versions carries over.
    stack: { recovery: { bundle, result, at } },
    client: { ...fresh, counter: s.client.counter, localAudit: [...s.client.localAudit, { time: at, event: 'recovered', data: { bundle, result } }], ops: s.client.ops, opsDone: s.client.opsDone },
  };
}

export async function recover(
  deps: RecoverDeps,
  opts: { confirm: string; clients?: ClientCopy[]; readVolumeLedger?: () => Promise<string | null>; waitForApprovalMs?: number; lockWaitMs?: number; onStep?: (step: RecoverStep) => void | Promise<void> },
): Promise<{ bundle: string; verification: Verification; approved: boolean; adopted: string[]; quarantined: string[] }> {
  const config = requireConfig(deps);
  if (opts.confirm !== config.name) throw new Error(`Type the stack name (${config.name}) to recover it.`);
  await checkRelay(deps);
  const dir = deps.dir ?? macCloudDir();
  const now = deps.now ?? Date.now;
  const state = readMacCloudState(dir);
  const oldKey = state.execKey ?? state.client.pinnedHostKey;
  const deviceId = state.relay?.deviceId;
  if (!oldKey || !deviceId) throw new Error('This Mac never pinned a cloud host: there is nothing to recover. Run sideboard cloud deploy.');
  const device = new MacClientStore(dir).load().device;
  if (!device) throw new Error('This Mac has no enrolled key to read the relay’s copies with.');

  // 1. Collect. Nothing is forgotten or destroyed yet.
  const copies: { source: string; raw: unknown }[] = [];
  const evidence = await readRelayEvidence({ relayUrl: deps.relay.relayUrl, relayOrigin: deps.relay.origin, deviceId, accountToken: deps.relay.accountToken, key: device });
  copies.push({ source: 'relay', raw: 'error' in evidence ? null : evidence.ledger });
  if ('error' in evidence) deps.out(`The relay did not return its copies (${evidence.error}).`);
  const hostApp = hostAppName(config.name);
  const readVolume =
    opts.readVolumeLedger ??
    (async () => {
      const m = (await deps.fly.getApp(hostApp)) ? (await deps.fly.listMachines(hostApp)).find((x) => x.metadata[STACK_LABEL] === config.name && x.state === 'started') : undefined;
      if (!m) return null;
      const r = await deps.fly.exec(hostApp, m.id, ['cat', '/data/ledger.json']).catch(() => null);
      return r && r.exitCode === 0 ? r.stdout : null;
    });
  copies.push({ source: 'volume', raw: await readVolume() });
  for (const c of opts.clients ?? []) if (c.ledger !== undefined) copies.push({ source: `client:${c.label}`, raw: c.ledger });
  const checkpoints = [
    ...(state.client.ledgerHead ? [{ source: 'this Mac', ...state.client.ledgerHead }] : []),
    ...(opts.clients ?? []).flatMap((c) => (c.ledgerHead ? [{ source: `client:${c.label}`, ...c.ledgerHead }] : [])),
  ];
  await opts.onStep?.('collected');

  // 2. Verify.
  const { ledgers, ...verification } = verifyEvidence(oldKey, copies, checkpoints);
  deps.out(`Recovery evidence: ${verification.result} (chain to seq ${verification.seq}; ${verification.sources.map((s) => `${s.source} ${s.valid ? `seq ${s.seq}` : (s.note ?? 'invalid')}`).join(', ')}).`);
  if (verification.divergence) deps.out(`Diverged: ${verification.divergence.sources.join(' and ')} differ at seq ${verification.divergence.seq}. Nothing is re-adopted automatically.`);
  await opts.onStep?.('verified');

  // 3. Preserve, before anything that could destroy evidence.
  const path = bundlePath(dir, deviceId);
  const log = mergeLogs('error' in evidence ? [] : (evidence.log as LogEntry[]), state.client.log, ...(opts.clients ?? []).map((c) => c.log));
  const bundle: RecoveryBundle = { v: 1, stack: config.name, oldHost: { key: oldKey, deviceId }, at: now(), verification, log, ledgers };
  const bundleHash = writeBundle(path, bundle);
  deps.out(`Wrote the recovery bundle to ${path}.`);
  await opts.onStep?.('preserved');

  // 4. Fence the old host.
  const existing = await deps.fly.getApp(hostApp);
  if (existing) {
    const machines = await deps.fly.listMachines(hostApp);
    const ours = existing.org === config.fly.org && existing.network === stackNetworkName(config.name) && machines.every((m) => m.metadata[STACK_LABEL] === config.name);
    if (!ours) throw new Error(`${hostApp} is not this stack’s (org, network or machine labels differ). Nothing was deleted; the bundle is kept.`);
    await deps.fly.deleteApp(hostApp);
    for (let i = 0; (await deps.fly.getApp(hostApp)) !== null; i++) {
      if (i >= 60) throw new Error(`Fly is still deleting ${hostApp}. Run sideboard cloud deploy --recover again.`);
      await (deps.sleep ?? ((t: number) => new Promise((r) => setTimeout(r, t))))(1000);
    }
  }
  const token = state.stack?.flyToken as { id?: string } | undefined;
  if (token?.id) await deps.tokens.revokeToken(token.id).catch(() => deps.out(`Revoke the old workspaces-app token yourself: fly tokens revoke ${token.id}`));
  const client = new CloudClient({ relayUrl: deps.relay.relayUrl, deviceId, credentials: { accountToken: deps.relay.accountToken }, store: new MacClientStore(dir), openSocket: openNodeSocket, mode: 'enrolled', execKey: oldKey });
  try {
    await client.connect().catch(() => undefined);
    const locked = await lockCloud(client, { hostWaitMs: opts.lockWaitMs ?? 1500 });
    if (!locked.relayDisconnect) throw new Error('The relay did not forget the old cloud device. Run sideboard cloud deploy --recover again; the bundle is kept.');
  } finally {
    client.close();
  }
  updateMacCloudState((s) => forgetOldIdentity(s, path, verification.result, now()), dir);
  deps.out('Fenced the old host: its app is gone, its token revoked, and this Mac signed the final Lock.');
  await opts.onStep?.('fenced');

  // 5. A new host: new identity, new pairing.
  const deployed = await deploy(deps, { workspaces: true, ...(opts.waitForApprovalMs !== undefined ? { waitForApprovalMs: opts.waitForApprovalMs } : {}) });
  await opts.onStep?.('deployed');
  if (!deployed.approved) {
    deps.out('Approve the new cloud host on this Mac, then run sideboard cloud deploy --recover --adopt to re-adopt workspaces.');
    return { bundle: path, verification, approved: false, adopted: [], quarantined: [] };
  }

  // 6. Re-adopt by the result.
  const done = await adoptFromBundle(deps, path, bundleHash);
  await opts.onStep?.('adopted');
  return { bundle: path, verification, approved: true, ...done };
}

async function installAdoption(deps: CloudCliDeps, stack: string, add: AdoptEntry[], result: RecoveryResult, bundleHash: string): Promise<void> {
  const app = hostAppName(stack);
  const host = (await deps.fly.listMachines(app)).find((m) => m.metadata[STACK_LABEL] === stack && m.state !== 'destroyed');
  if (!host) throw new Error('The new cloud host is not running.');
  const prior = parseAdoptEnv((await deps.fly.getMachineEnv(app, host.id))[ADOPT_ENV]);
  const machines = [...(prior?.machines ?? []).filter((m) => !add.some((a) => a.machineId === m.machineId)), ...add];
  const list: AdoptList = { result, bundleHash, machines };
  const v = await deps.fly.restartMachine(app, host.id, undefined, { [ADOPT_ENV]: JSON.stringify(list) });
  await deps.fly.waitMachine(app, host.id, 'started', 120, v);
}

async function entryFor(fly: WorkspaceFlyApi, app: string, m: { id: string; metadata: Record<string, string> }, by: AdoptEntry['by']): Promise<{ entry: AdoptEntry; token: string }> {
  const { token, tokenHash } = newMachineToken();
  // The volume by the name pool-create gave it.
  const volumes = await fly.listVolumes(app);
  const volumeId = volumes.find((v) => v.name === `ws_${String(m.metadata[LABELS.workspace]).slice(3, 20).replace(/-/g, '_')}`.toLowerCase())?.id ?? null;
  return {
    token,
    entry: {
      machineId: m.id,
      workspaceId: m.metadata[LABELS.workspace]!,
      project: m.metadata[LABELS.project] ?? '',
      repo: m.metadata[LABELS.repo] ?? '',
      branch: m.metadata[LABELS.branch] ?? '',
      volumeId,
      opId: m.metadata[LABELS.op] ?? null,
      tokenHash,
      by,
    },
  };
}

const pinFiles = (hostKey: string, token: string) => [
  { guestPath: WORKSPACE_PATHS.hostKey, rawValue: `${hostKey}\n` },
  { guestPath: WORKSPACE_PATHS.machineToken, rawValue: `${token}\n` },
];

/** Step 6: adopt the verified inventory, quarantine every other machine labelled for this stack. */
export async function adoptFromBundle(deps: CloudCliDeps, path: string, bundleHash?: string): Promise<{ adopted: string[]; quarantined: string[] }> {
  const config = requireConfig(deps);
  const body = readFileSync(path, 'utf8');
  const bundle = JSON.parse(body) as RecoveryBundle;
  const hash = bundleHash ?? sha256B64url(utf8(body));
  const newKey = readMacCloudState(deps.dir).execKey;
  if (!newKey) throw new Error('This Mac has not read the new host’s key yet. Run sideboard cloud deploy first.');
  const fly = workspaceFly(deps);
  const app = workspacesAppName(config.name);
  const verified = bundle.verification.result === 'verified';
  const inventory = new Map(bundle.verification.inventory.map((i) => [i.workspaceId, i.opId]));
  const machines = (await fly.listMachines(app)).filter((m) => m.metadata[LABELS.stack] === config.name && m.metadata[LABELS.role] === 'workspace' && m.state !== 'destroyed');
  const adopt: { entry: AdoptEntry; token: string }[] = [];
  const quarantined: string[] = [];
  for (const m of machines) {
    const ws = m.metadata[LABELS.workspace];
    const inInventory = verified && ws !== undefined && inventory.has(ws) && (inventory.get(ws) === null || inventory.get(ws) === m.metadata[LABELS.op]);
    if (inInventory) adopt.push(await entryFor(fly, app, m, 'inventory'));
    else {
      await fly.stopMachine(app, m.id);
      quarantined.push(m.id);
    }
  }
  // The host learns the hashes first, so a machine that restarts on its new token is known when it connects.
  if (adopt.length > 0) await installAdoption(deps, config.name, adopt.map((a) => a.entry), bundle.verification.result, hash);
  for (const a of adopt) await fly.replaceMachineFiles(app, a.entry.machineId, pinFiles(newKey, a.token));
  const adopted = adopt.map((a) => a.entry.machineId);
  bundle.adoption = { at: (deps.now ?? Date.now)(), adopted, quarantined, byHand: bundle.adoption?.byHand ?? [] };
  writeBundle(path, bundle);
  deps.out(`Re-adopted ${adopted.length} workspace machine(s); quarantined ${quarantined.length}${quarantined.length ? ` (stopped: ${quarantined.join(', ')})` : ''}.`);
  if (!verified && quarantined.length > 0) deps.out('Review each quarantined machine (labels, volume, creation time) and adopt it with sideboard cloud deploy --recover --adopt <machine id>.');
  return { adopted, quarantined };
}

/** The person adopts one quarantined machine, after any result. The host audits it with the result and `by: person`. */
export async function adoptMachineByHand(deps: CloudCliDeps, machineId: string): Promise<void> {
  const config = requireConfig(deps);
  const state = readMacCloudState(deps.dir);
  const recovery = state.stack?.recovery as { bundle?: string } | undefined;
  if (!recovery?.bundle || !existsSync(recovery.bundle)) throw new Error('No recovery bundle on this Mac.');
  const body = readFileSync(recovery.bundle, 'utf8');
  const bundle = JSON.parse(body) as RecoveryBundle;
  const newKey = state.execKey;
  if (!newKey) throw new Error('This Mac has not read the new host’s key yet.');
  const fly = workspaceFly(deps);
  const app = workspacesAppName(config.name);
  const m = (await fly.listMachines(app)).find((x) => x.id === machineId);
  if (!m || m.metadata[LABELS.stack] !== config.name || m.metadata[LABELS.role] !== 'workspace' || !m.metadata[LABELS.workspace]) throw new Error(`${machineId} is not a workspace machine of this stack.`);
  const a = await entryFor(fly, app, m, 'person');
  await installAdoption(deps, config.name, [a.entry], bundle.verification.result, sha256B64url(utf8(body)));
  await fly.replaceMachineFiles(app, machineId, pinFiles(newKey, a.token));
  if (m.state !== 'started') await fly.startMachine(app, machineId);
  bundle.adoption = { at: bundle.adoption?.at ?? (deps.now ?? Date.now)(), adopted: bundle.adoption?.adopted ?? [], quarantined: (bundle.adoption?.quarantined ?? []).filter((id) => id !== machineId), byHand: [...(bundle.adoption?.byHand ?? []), machineId] };
  writeBundle(recovery.bundle, bundle);
  deps.out(`Adopted ${machineId} by hand (recovery result: ${bundle.verification.result}).`);
}
