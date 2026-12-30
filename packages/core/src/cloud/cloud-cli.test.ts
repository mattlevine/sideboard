import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { saveEnvironmentPatch } from '../store/env-vars.js';
import { openJsonWithKey } from '../store/secure-file.js';
import { loadSecretVault, saveSecretVault } from '../store/secret-vault.js';
import { deploy, ENROLL_TOKEN_ENV, OWNER_SECRET_ENV, VAULT_KEY_ENV } from './cli/deploy.js';
import { destroy, plan, rotateVaultKey, status, vaultKeyName } from './cli/manage.js';
import { MemoryClientStore } from './client/client-state.js';
import { CloudClient } from './client/cloud-client.js';
import { openNodeSocket } from './client/node-socket.js';
import { pairingCode } from './keys.js';
import { macCloudStatePath, readMacCloudState } from './mac-state.js';
import { canary, until } from './testing/cloud-stack.js';
import { startCliStack, type CliStack } from './testing/cli-stack.js';
import { MitmRelay } from './testing/mitm-relay.js';

/** Deploy until the code is printed, approve from the desktop client role, let deploy finish. */
async function deployAndApprove(stack: CliStack, ids: () => string[] = () => []) {
  const running = deploy(stack.deps, { waitForApprovalMs: 20_000 });
  await until(() => Boolean(readMacCloudState(stack.dir).execKey), 10_000, 'deploy read the key');
  const agent = stack.agent();
  await agent.start();
  await until(() => agent.status().view.kind === 'approve', 5000, 'approve view');
  const approved = await agent.approve(ids());
  expect(approved.ok).toBe(true);
  const result = await running;
  return { agent, result };
}

function ownerSecretOnFly(stack: CliStack): boolean {
  return [...(stack.fly.apps.get('matt-host')?.secrets.keys() ?? [])].includes(OWNER_SECRET_ENV);
}

describe('sideboard cloud on Fly (S1c), against a fake Machines API', () => {
  let stack: CliStack;
  let mitm: MitmRelay | null = null;
  afterEach(async () => {
    await mitm?.close();
    mitm = null;
    await stack?.close();
  });

  it('deploys the cloud host only, on its own network, with no services or public IPs (check 9, fly half)', async () => {
    stack = await startCliStack();
    await deployAndApprove(stack);
    const create = stack.fly.calls.find((c) => c.method === 'createApp')!;
    expect(create.args).toEqual({ name: 'matt-host', org: 'sideboard-stack', network: 'matt-cloud' });
    const machine = stack.fly.calls.find((c) => c.method === 'createMachine')!.args as { services: unknown[]; image: string; guest: unknown; mount: unknown };
    expect(machine.services).toEqual([]);
    expect(machine.image).toMatch(/@sha256:[0-9a-f]{64}$/);
    expect(machine.guest).toEqual({ cpuKind: 'shared', cpus: 1, memoryMb: 256 });
    expect(stack.fly.apps.get('matt-host')!.volumes).toMatchObject([{ name: 'host_data', autoBackupEnabled: false, snapshotRetention: 1 }]);
    expect(stack.fly.calls.filter((c) => c.method === 'createApp').map((c) => c.app)).toEqual(['matt-host']);
    const s = await status(stack.deps);
    expect(s.publicIps).toEqual([]);
    expect(s.problems).toEqual([]);
    // Converge again: nothing new is created.
    const before = stack.fly.calls.length;
    await deploy(stack.deps, { waitForApprovalMs: 0 });
    expect(stack.fly.calls.slice(before).some((c) => /^create/.test(c.method))).toBe(false);
    expect((await plan(stack.deps)).every((r) => r.done)).toBe(true);
  });

  it('reads the identity key only through Fly exec; a relay with another key changes only the Needs you code (check 8, fly half)', async () => {
    stack = await startCliStack();
    const running = deploy(stack.deps, { waitForApprovalMs: 3000 });
    await until(() => Boolean(readMacCloudState(stack.dir).execKey), 10_000, 'deploy read the key');
    const exec = stack.fly.calls.filter((c) => c.method === 'exec');
    expect(exec[0]!.args).toMatchObject({ cmd: ['cat', '/data/identity.pub'] });
    const realKey = stack.hosts[0]!.host.identity.publicKey;
    expect(stack.out).toContain(`Approve when your Mac shows ${pairingCode(realKey)}`);
    // The desktop goes through a relay that substitutes the key.
    mitm = new MitmRelay(stack.relayUrl);
    await mitm.start();
    const fake = mitm.impersonateHost();
    const agent = stack.agent(mitm.url);
    await agent.start();
    const view = agent.status().view;
    expect(view).toMatchObject({ kind: 'mismatch', code: pairingCode(fake.publicKey), execCode: pairingCode(realKey) });
    expect(await agent.approve([])).toMatchObject({ ok: false });
    const result = await running;
    expect(result).toEqual({ code: pairingCode(realKey), approved: false });
    expect((await status(stack.deps)).code).toBe(pairingCode(realKey));
  });

  it('keeps the identity key home and discards the owner secret after approval (check 5, fly half) (check 6, fly half)', async () => {
    stack = await startCliStack();
    const secret = canary();
    saveEnvironmentPatch({ ANTHROPIC_API_KEY: secret });
    const { agent, result } = await deployAndApprove(stack, () => ['env::ANTHROPIC_API_KEY']);
    expect(result.approved).toBe(true);
    const identitySecret = stack.hosts[0]!.host.identity.secretKey;
    const ownerSecretsSet = stack.fly.secretHistory.map((v) => v[OWNER_SECRET_ENV]).filter(Boolean);
    const everything = [
      stack.out.join('\n'),
      readFileSync(macCloudStatePath(stack.dir), 'utf8'),
      JSON.stringify(stack.fly.secretHistory),
      JSON.stringify(stack.fly.calls),
      stack.hostLog.join('\n'),
    ].join('\n');
    expect(everything).not.toContain(identitySecret);
    expect(everything.replace(JSON.stringify(stack.fly.secretHistory), '')).not.toContain(secret);
    // After approval: not on Fly, not on this Mac.
    expect(await stack.fly.listSecrets('matt-host')).toEqual([VAULT_KEY_ENV]);
    expect(readFileSync(macCloudStatePath(stack.dir), 'utf8')).not.toContain(ownerSecretsSet[0]!);
    expect(readMacCloudState(stack.dir).ownerSecretState).toBe('consumed');
    expect(agent.status().view.kind).toBe('none');
  });

  it('finishes the unset on the next status when the CLI stopped after the commit; never unsets before it (check 19, fly half) (check 22, fly half)', async () => {
    stack = await startCliStack();
    // The CLI stops right after printing the code (it never sees the approval).
    const first = await deploy(stack.deps, { waitForApprovalMs: 0 });
    expect(first.approved).toBe(false);
    const agent = stack.agent();
    await agent.start();
    await until(() => agent.status().view.kind === 'approve', 5000, 'approve view');
    expect((await agent.approve([])).ok).toBe(true);
    const committedAt = readMacCloudState(stack.dir).ownerBound!.relayAckAt;
    // Committed, CLI gone: the secret is still on Fly, and the host already refuses it.
    expect(ownerSecretOnFly(stack)).toBe(true);
    expect(stack.fly.calls.some((c) => c.method === 'unsetSecrets')).toBe(false);
    const ownerSecret = readMacCloudState(stack.dir).ownerSecret!;
    const thief = new CloudClient({
      relayUrl: stack.relayUrl,
      deviceId: readMacCloudState(stack.dir).relay!.deviceId,
      credentials: { accountToken: stack.macToken },
      store: new MemoryClientStore(),
      openSocket: openNodeSocket,
      mode: 'owner',
      ownerSecret,
      execKey: readMacCloudState(stack.dir).execKey!,
    });
    await thief.connect();
    await expect(thief.openSession()).rejects.toThrow('owner_bound');
    thief.close();
    // The next status finishes it.
    await status(stack.deps);
    expect(ownerSecretOnFly(stack)).toBe(false);
    const unset = stack.fly.calls.filter((c) => c.method === 'unsetSecrets');
    expect(unset.map((c) => c.args)).toEqual([{ names: [ENROLL_TOKEN_ENV, OWNER_SECRET_ENV].sort() }]);
    expect(unset[0]!.at).toBeGreaterThanOrEqual(committedAt);
    expect(readMacCloudState(stack.dir).ownerSecret).toBeUndefined();
    // The restart that drops the secret is an update with the new secrets version.
    const restart = stack.fly.calls.filter((c) => c.method === 'restartMachine').pop()!;
    expect((restart.args as { minSecretsVersion?: number }).minSecretsVersion).toBeGreaterThan(0);
  });

  it('waits for the whole approval before the restart, or the grace period if the desktop stopped', async () => {
    stack = await startCliStack();
    await deploy(stack.deps, { waitForApprovalMs: 0 });
    const agent = stack.agent();
    await agent.start();
    await until(() => agent.status().view.kind === 'approve', 5000, 'approve view');
    expect((await agent.approve([])).ok).toBe(true);
    // As if the desktop had died after the commit, before it finished.
    const { updateMacCloudState } = await import('./mac-state.js');
    updateMacCloudState((s) => ({ ...s, approvedAt: undefined }), stack.dir);
    const { finishBootstrap } = await import('./cli/deploy.js');
    const config = (await import('./stack-config.js')).readStackConfig(stack.dir)!;
    expect(await finishBootstrap(stack.deps, config)).toBe('waiting');
    expect(ownerSecretOnFly(stack)).toBe(true);
    const later = readMacCloudState(stack.dir).ownerBound!.relayAckAt + 3 * 60_000;
    expect(await finishBootstrap({ ...stack.deps, now: () => later }, config)).toBe('done');
    expect(ownerSecretOnFly(stack)).toBe(false);
  });

  it('re-pairs before approval only, and the old secret stops working (check 7, fly half)', async () => {
    stack = await startCliStack();
    await deploy(stack.deps, { waitForApprovalMs: 0 });
    const old = readMacCloudState(stack.dir).ownerSecret!;
    await deploy(stack.deps, { rePair: true, waitForApprovalMs: 0 });
    const fresh = readMacCloudState(stack.dir).ownerSecret!;
    expect(fresh).not.toBe(old);
    await until(() => stack.hosts.length >= 2 && stack.hosts[stack.hosts.length - 1]!.host.relayMerged, 5000, 'host restarted');
    const stale = new CloudClient({
      relayUrl: stack.relayUrl,
      deviceId: readMacCloudState(stack.dir).relay!.deviceId,
      credentials: { accountToken: stack.macToken },
      store: new MemoryClientStore(),
      openSocket: openNodeSocket,
      mode: 'owner',
      ownerSecret: old,
      execKey: readMacCloudState(stack.dir).execKey!,
    });
    await stale.connect();
    await expect(stale.openSession()).rejects.toThrow('owner proof rejected');
    stale.close();
    const agent = stack.agent();
    await agent.start();
    await until(() => agent.status().view.kind === 'approve', 5000, 'approve view');
    expect((await agent.approve([])).ok).toBe(true);
    await expect(deploy(stack.deps, { rePair: true, waitForApprovalMs: 0 })).rejects.toThrow('already approved');
  });

  it('rotates the vault key so old copies cannot be read, and the vault survives', async () => {
    stack = await startCliStack();
    const value = canary();
    saveEnvironmentPatch({ OPENAI_API_KEY: value });
    await deployAndApprove(stack, () => ['env::OPENAI_API_KEY']);
    const oldKey = Buffer.from(stack.fly.secretHistory.find((v) => v[VAULT_KEY_ENV])![VAULT_KEY_ENV]!, 'hex');
    const vaultFile = join(stack.dir, '..', 'fly-volumes', 'matt-host', 'vault.json');
    expect(openJsonWithKey<{ items: { value: string }[] }>(readFileSync(vaultFile, 'utf8'), oldKey).items[0]!.value).toBe(value);
    const id = await rotateVaultKey(stack.deps);
    expect((await status(stack.deps)).vaultKeyId).toBe(id);
    expect(() => openJsonWithKey(readFileSync(vaultFile, 'utf8'), oldKey)).toThrow();
    expect(await stack.fly.listSecrets('matt-host')).toEqual([vaultKeyName(1)]);
    const host = stack.hosts[stack.hosts.length - 1]!.host;
    expect(host.store.vault().items.map((i) => i.value)).toEqual([value]);
  });

  it('destroys only with the typed name, forgets the relay device and deletes the app', async () => {
    stack = await startCliStack();
    await deployAndApprove(stack);
    await expect(destroy(stack.deps, 'nope')).rejects.toThrow('Type the stack name');
    saveSecretVault({ ...loadSecretVault(), retiredConnectionTokens: ['made-up-replaced-token'] });
    await destroy(stack.deps, 'matt');
    // With the host gone, no old connected token is kept for it (§28).
    expect(loadSecretVault().retiredConnectionTokens).toBeUndefined();
    expect(stack.fly.apps.has('matt-host')).toBe(false);
    const rows = await fetch(`${stack.origin}/remote/cloud`, { headers: { Authorization: `Bearer ${stack.macToken}` } }).then((r) => r.json());
    expect((rows as { hosts: unknown[] }).hosts).toEqual([]);
    expect(readMacCloudState(stack.dir).relay).toBeUndefined();
  });

  it('refuses a relay without cloud support and an org the token cannot use', async () => {
    stack = await startCliStack({ orgs: ['personal'] });
    await expect(deploy(stack.deps)).rejects.toThrow('cannot use org "sideboard-stack"');
    const deps = { ...stack.deps, relay: { ...stack.deps.relay, fetchImpl: (async () => new Response('{"ok":true}')) as typeof fetch } };
    await expect(deploy(deps)).rejects.toThrow('does not support cloud hosts');
  });
});
