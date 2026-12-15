import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { saveEnvironmentPatch } from '../store/env-vars.js';
import { openJsonWithKey } from '../store/secure-file.js';
import { deploy, ENROLL_TOKEN_ENV, OWNER_SECRET_ENV } from './cli/deploy.js';
import { destroy, rotateVaultKey, status } from './cli/manage.js';
import { FlyHttp, FlyHttpError } from './fly/fly-http.js';
import { readMacCloudState, updateMacCloudState } from './mac-state.js';
import { MacCloudAgent } from './mac-agent.js';
import { readStackConfig, writeStackConfig } from './stack-config.js';
import { canary, until } from './testing/cloud-stack.js';
import { startCliStack, type CliStack } from './testing/cli-stack.js';

/** Review findings on S1c (#595): each failed before its fix, against the fake Machines API. */

async function deployAndApprove(stack: CliStack, ids: string[] = [], deps = stack.deps) {
  const running = deploy(deps, { waitForApprovalMs: 20_000 });
  await until(() => Boolean(readMacCloudState(deps.dir).execKey), 10_000, 'key read');
  const agent = new MacCloudAgent({ relayUrl: stack.relayUrl, accountToken: stack.macToken, dir: deps.dir });
  await agent.start();
  await until(() => agent.status().view.kind === 'approve', 5000, 'approve view');
  expect((await agent.approve(ids)).ok).toBe(true);
  await running;
  return agent;
}

const hostSecrets = (stack: CliStack) => [...(stack.fly.apps.get('matt-host')?.secrets.keys() ?? [])].sort();

describe('sideboard cloud review fixes (S1c)', () => {
  let stack: CliStack;
  const agents: MacCloudAgent[] = [];
  afterEach(async () => {
    for (const a of agents.splice(0)) a.stop();
    const open = stack;
    stack = undefined as unknown as CliStack; // a later test without a stack must not close this one twice
    await open?.close();
  });

  it('destroys only an app that is this stack’s, waits for Fly to finish, and keeps state to retry the relay (finding 1)', async () => {
    stack = await startCliStack();
    agents.push(await deployAndApprove(stack));
    // An app with the same name in another org is not ours (machine labels: the next test).
    const app = stack.fly.apps.get('matt-host')!;
    app.org = 'someone-else';
    await expect(destroy(stack.deps, 'matt')).rejects.toThrow(/not this stack’s/);
    expect(stack.fly.calls.some((c) => c.method === 'deleteApp')).toBe(false);
    expect(readMacCloudState(stack.dir).relay).toBeTruthy();
    app.org = 'sideboard-stack';
    // Fly answers 202; the CLI waits until the app is really gone. The relay fails once: state is kept.
    stack.fly.deleteLag = 2;
    let failForget = true;
    const deps = {
      ...stack.deps,
      relay: {
        ...stack.deps.relay,
        fetchImpl: (async (url: string | URL, init?: RequestInit) => {
          if (String(url).endsWith('/remote/cloud/forget') && failForget) {
            failForget = false;
            return new Response('{"ok":false,"error":"relay down"}', { status: 503 });
          }
          return fetch(url, init);
        }) as typeof fetch,
      },
    };
    await expect(destroy(deps, 'matt')).rejects.toThrow(/relay/);
    expect(stack.fly.apps.has('matt-host')).toBe(false);
    expect(readMacCloudState(stack.dir).relay?.deviceId).toBeTruthy();
    await destroy(deps, 'matt');
    expect(readMacCloudState(stack.dir).relay).toBeUndefined();
  });

  it('destroys an app with no machines (a deploy that stopped before the machine), never one with a machine labelled for another stack', async () => {
    stack = await startCliStack();
    stack.fly.failNext('createMachine');
    await expect(deploy(stack.deps, { waitForApprovalMs: 0 })).rejects.toThrow();
    const app = stack.fly.apps.get('matt-host')!;
    expect(app.machines).toHaveLength(0);
    // A machine labelled for another stack, in the same org and network: not ours.
    app.machines.push({ id: 'm-other', state: 'started', image: 'x', region: 'iad', metadata: { 'sideboard-stack': 'other' }, spec: {} as never });
    await expect(destroy(stack.deps, 'matt')).rejects.toThrow(/not this stack’s/);
    expect(stack.fly.calls.some((c) => c.method === 'deleteApp')).toBe(false);
    // With no machines at all, the app is this stack's: same org, same network.
    app.machines.length = 0;
    await destroy(stack.deps, 'matt');
    expect(stack.fly.apps.has('matt-host')).toBe(false);
    expect(readMacCloudState(stack.dir).relay).toBeUndefined();
  });

  it('finishes an interrupted rotation instead of replacing the only key that opens the vault (finding 2)', async () => {
    stack = await startCliStack();
    const value = canary();
    saveEnvironmentPatch({ OPENAI_API_KEY: value });
    agents.push(await deployAndApprove(stack, ['env::OPENAI_API_KEY']));
    // The machine is down right after the update: exec answers 412 once.
    stack.fly.failNext('exec', new FlyHttpError(412, 'machine not started'));
    // Promotion fails after the host re-encrypted with the new key.
    stack.fly.failNext('unsetSecrets');
    await expect(rotateVaultKey(stack.deps)).rejects.toThrow();
    await rotateVaultKey(stack.deps);
    const keys = hostSecrets(stack).filter((n) => n.startsWith('SIDEBOARD_CLOUD_VAULT_KEY'));
    expect(keys).toHaveLength(1);
    const host = stack.hosts[stack.hosts.length - 1]!.host;
    expect(host.store.vault().items.map((i) => i.value)).toEqual([value]);
    const current = Buffer.from(stack.fly.apps.get('matt-host')!.secrets.get(keys[0]!)!, 'hex');
    const vaultFile = join(stack.dir, '..', 'fly-volumes', 'matt-host', 'vault.json');
    expect(openJsonWithKey<{ items: unknown[] }>(readFileSync(vaultFile, 'utf8'), current).items).toHaveLength(1);
  });

  it('keeps the pending machine update until it succeeds (finding 3) (check 19, fly half) (check 22, fly half)', async () => {
    stack = await startCliStack();
    await deploy(stack.deps, { waitForApprovalMs: 0 });
    const agent = stack.agent();
    agents.push(agent);
    await agent.start();
    await until(() => agent.status().view.kind === 'approve', 5000, 'approve view');
    expect((await agent.approve([])).ok).toBe(true);
    stack.fly.failNext('restartMachine');
    await expect(status(stack.deps)).rejects.toThrow();
    expect(hostSecrets(stack)).not.toContain(OWNER_SECRET_ENV);
    const restarts = () => stack.fly.calls.filter((c) => c.method === 'restartMachine').length;
    const before = restarts();
    await status(stack.deps);
    expect(restarts()).toBe(before + 1);
    expect((stack.fly.calls.filter((c) => c.method === 'restartMachine').pop()!.args as { minSecretsVersion?: number }).minSecretsVersion).toBeGreaterThan(0);
    expect(readMacCloudState(stack.dir).stack?.machineSecretsVersion).toBe(readMacCloudState(stack.dir).stack?.secretsVersion);
  });

  it('hands off to an already-open desktop, and re-pairs from a second Mac with its own state (finding 4) (check 7)', async () => {
    stack = await startCliStack();
    // The desktop is open before deploy writes anything.
    const agent = stack.agent();
    agents.push(agent);
    await agent.start();
    const running = deploy(stack.deps, { waitForApprovalMs: 0 });
    await running;
    await until(() => agent.status().view.kind === 'approve', 8000, 'Approve without a restart');
    // A second Mac, its own ~/.sideboard/cloud, the same Fly and relay account, re-pairs.
    const second = mkdtempSync(join(tmpdir(), 'second-mac-'));
    writeStackConfig(readStackConfig(stack.dir)!, second);
    const deps2 = { ...stack.deps, dir: second };
    await deploy(deps2, { rePair: true, waitForApprovalMs: 0 });
    expect(readMacCloudState(second).relay?.deviceId).toBe(readMacCloudState(stack.dir).relay?.deviceId);
    const agent2 = new MacCloudAgent({ relayUrl: stack.relayUrl, accountToken: stack.macToken, dir: second });
    agents.push(agent2);
    await agent2.start();
    await until(() => agent2.status().view.kind === 'approve', 8000, 'second Mac approve view');
    expect((await agent2.approve([])).ok).toBe(true);
    // The first Mac's secret no longer works: the host refuses its proof, and its Approve fails.
    await until(() => agent.status().error === 'owner proof rejected', 8000, 'first Mac refused');
    await expect(agent.approve([])).rejects.toThrow(/open an owner session first/);
  }, 30_000);

  it('recovers a first deploy interrupted before Fly took the secrets (finding 5)', async () => {
    stack = await startCliStack();
    stack.fly.failNext('setSecrets');
    await expect(deploy(stack.deps, { waitForApprovalMs: 0 })).rejects.toThrow();
    agents.push(await deployAndApprove(stack));
    expect(hostSecrets(stack)).not.toContain(OWNER_SECRET_ENV);
  });

  it('renews only an enrollment that expired before the host registered (finding 5)', async () => {
    stack = await startCliStack();
    // Fly took the secrets but the machine never came up.
    stack.fly.failNext('createMachine');
    await expect(deploy(stack.deps, { waitForApprovalMs: 0 })).rejects.toThrow();
    const first = readMacCloudState(stack.dir).relay!;
    expect(first.enrollExpiresAt).toBeGreaterThan(Date.now());
    // The token's 10 minutes pass with no host: deploy enrolls again and the host registers with that.
    updateMacCloudState((s) => ({ ...s, relay: { ...s.relay!, enrollExpiresAt: Date.now() - 1 } }), stack.dir);
    agents.push(await deployAndApprove(stack));
    const second = readMacCloudState(stack.dir).relay!;
    expect(second.deviceId).not.toBe(first.deviceId);
    expect(stack.hosts[stack.hosts.length - 1]!.host.state.owner).toBeTruthy();
  });

  it('keeps a renewed enrollment’s device id through a failed machine update, and reads the key through a 412 (review of #595, findings 2 and 3)', async () => {
    stack = await startCliStack();
    // The first host never reaches the relay, so its enrollment token is never spent.
    const deadRelay = { ...stack.deps, relay: { ...stack.deps.relay, relayUrl: 'ws://127.0.0.1:9/remote/relay' } };
    await deploy(deadRelay, { waitForApprovalMs: 0 });
    const first = readMacCloudState(stack.dir).relay!;
    // Its 10 minutes pass: the next deploy enrolls again, and the machine update fails.
    updateMacCloudState((s) => ({ ...s, relay: { ...s.relay!, enrollExpiresAt: Date.now() - 1 } }), stack.dir);
    stack.fly.failNext('restartMachine');
    await expect(deploy(stack.deps, { waitForApprovalMs: 0 })).rejects.toThrow(/restartMachine/);
    const renewed = readMacCloudState(stack.dir).relay!;
    expect(renewed.deviceId).not.toBe(first.deviceId);
    const machine = stack.fly.apps.get('matt-host')!.machines[0]!;
    expect(machine.spec.env.SIDEBOARD_CLOUD_DEVICE_ID).toBe(first.deviceId);
    // The rerun converges the machine on state; exec answers 412 once while it restarts.
    stack.fly.failNext('exec', new FlyHttpError(412, 'machine not started'));
    const agent = stack.agent();
    agents.push(agent);
    await agent.start();
    const running = deploy(stack.deps, { waitForApprovalMs: 20_000 });
    // The desktop was open throughout: it saw the renewed device before its host registered.
    await until(() => agent.status().view.kind === 'approve', 10_000, 'Approve after the rerun');
    expect(machine.spec.env.SIDEBOARD_CLOUD_DEVICE_ID).toBe(renewed.deviceId);
    expect(machine.spec.env.SIDEBOARD_CLOUD_RELAY_URL).toBe(stack.relayUrl);
    expect((await agent.approve([])).ok).toBe(true);
    expect((await running).approved).toBe(true);
    // Every wait after an update names the machine version the update returned.
    const waits = stack.fly.calls.filter((c) => c.method === 'waitMachine').map((c) => c.args as { version?: string });
    expect(waits[waits.length - 1]!.version).toMatch(/^v\d+$/);
    expect(readMacCloudState(stack.dir).stack).toMatchObject({ secretsVersion: stack.fly.apps.get('matt-host')!.secretsVersion, machineSecretsVersion: stack.fly.apps.get('matt-host')!.secretsVersion });
  }, 30_000);

  it('follows a renewed enrollment after the first host reached the relay and was refused (#595 follow-up)', async () => {
    stack = await startCliStack();
    // Fly took the secrets, but the machine never came up.
    stack.fly.failNext('createMachine');
    await expect(deploy(stack.deps, { waitForApprovalMs: 0 })).rejects.toThrow();
    const first = readMacCloudState(stack.dir).relay!;
    // The host then boots with a token the relay refuses (as one that expired during a relay outage would be).
    stack.fly.apps.get('matt-host')!.secrets.set(ENROLL_TOKEN_ENV, 'enrollment-token-the-relay-refuses');
    await deploy(stack.deps, { waitForApprovalMs: 0 });
    await until(() => stack.hostLog.some((l) => l.startsWith('relay error')), 5000, 'the relay refused the first host');
    expect(existsSync(join(stack.dir, '..', 'fly-volumes', 'matt-host', 'relay.key'))).toBe(false);
    // Its 10 minutes pass: deploy enrolls again, and the machine update fails once.
    updateMacCloudState((s) => ({ ...s, relay: { ...s.relay!, enrollExpiresAt: Date.now() - 1 } }), stack.dir);
    stack.fly.failNext('restartMachine');
    await expect(deploy(stack.deps, { waitForApprovalMs: 0 })).rejects.toThrow(/restartMachine/);
    const renewed = readMacCloudState(stack.dir).relay!;
    expect(renewed.deviceId).not.toBe(first.deviceId);
    // The rerun converges: the host registers as the renewed device, not the refused one, and Approve appears.
    const agent = stack.agent();
    agents.push(agent);
    await agent.start();
    const running = deploy(stack.deps, { waitForApprovalMs: 20_000 });
    await until(() => agent.status().view.kind === 'approve', 10_000, 'Approve after the rerun');
    expect((await agent.approve([])).ok).toBe(true);
    expect((await running).approved).toBe(true);
    expect(stack.hosts[stack.hosts.length - 1]!.host.state.owner).toBeTruthy();
  }, 30_000);

  it('reports a stopped host as stopped instead of failing on exec (review of #595, finding 3)', async () => {
    stack = await startCliStack();
    agents.push(await deployAndApprove(stack));
    stack.fly.apps.get('matt-host')!.machines[0]!.state = 'stopped';
    const s = await status(stack.deps);
    expect(s.machine?.state).toBe('stopped');
    expect(s.code).toBeNull();
    expect(s.problems.join('\n')).toMatch(/machine is stopped/);
  });

  it('never passes a credential from a Fly error into the terminal (finding 6)', async () => {
    const token = `FlyV1 fm2_${canary()}`;
    const fetchImpl = (async () => new Response(JSON.stringify({ error: `bad token ${token} (Bearer ${token})` }), { status: 401 })) as unknown as typeof fetch;
    const err = await new FlyHttp(token, { fetchImpl }).whoami().catch((e: unknown) => e);
    expect(String(err)).not.toContain(token.slice(6));
    expect(String(err)).toContain('[redacted]');
    // A bare token (no prefix) that the 200-character cut would split is redacted whole first.
    const bare = canary();
    const long = (async () => new Response(`${'x'.repeat(190)}${bare}`, { status: 500 })) as unknown as typeof fetch;
    const cut = await new FlyHttp(bare, { fetchImpl: long }).whoami().catch((e: unknown) => e);
    expect(String(cut)).not.toContain(bare.slice(0, 10));
  });

  it('reports the image the machine runs, not a newer release it was never given (finding 7)', async () => {
    stack = await startCliStack();
    agents.push(await deployAndApprove(stack));
    const first = readMacCloudState(stack.dir).stack?.image;
    writeStackConfig({ ...readStackConfig(stack.dir)!, release: '0.1.999' }, stack.dir);
    const deps = { ...stack.deps, resolveImage: async () => `ghcr.io/example/sideboard-cloud-host@sha256:${'ef'.repeat(32)}` };
    await deploy(deps, { waitForApprovalMs: 0 });
    expect(readMacCloudState(stack.dir).stack?.image).toBe(first);
    expect(stack.out.join('\n')).toMatch(/runs .* stack\.toml asks for 0\.1\.999/);
    expect((await status(deps)).machine?.image).toBe(first);
  });
});
