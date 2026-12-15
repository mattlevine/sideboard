import { readFileSync } from 'node:fs';
import { saveEnvironmentPatch } from '../store/env-vars.js';
import { canary } from './testing/cloud-stack.js';
import { afterEach, describe, expect, it } from 'vitest';
import { deploy } from './cli/deploy.js';
import { FLY_TOKEN_ENV, rotateFlyToken, TOKEN_WARN_MS, workspacesStatus, WORKSPACES_ENV } from './cli/workspaces.js';
import { macCloudStatePath, readMacCloudState } from './mac-state.js';
import { parseStackConfig, readStackConfig } from './stack-config.js';
import { until } from './testing/cloud-stack.js';
import { startCliStack, type CliStack } from './testing/cli-stack.js';

/**
 * S2b's CLI half (docs/system/self-hosted-cloud.md §2.4 T3, §6.1, §9.1):
 * `deploy --workspaces`, the workspaces-app token, `rotate fly-token`, and
 * what `status` reports, against the fake Fly and a fake flyctl.
 */

async function deployWithWorkspaces(stack: CliStack) {
  const running = deploy(stack.deps, { waitForApprovalMs: 20_000, workspaces: true });
  await until(() => Boolean(readMacCloudState(stack.dir).execKey), 10_000, 'deploy read the key');
  const agent = stack.agent();
  await agent.start();
  await until(() => agent.status().view.kind === 'approve', 5000, 'approve view');
  expect((await agent.approve([])).ok).toBe(true);
  return running;
}

describe('sideboard cloud: the workspaces app and its token (S2b)', () => {
  let stack: CliStack;
  afterEach(async () => {
    await stack?.close();
    stack = undefined as never;
  });

  it('creates the workspaces app on the stack network with no secrets, and puts a 90-day app-scoped token on the host only (S2 check 21, fake fly) (S2 check 6, fake fly)', async () => {
    stack = await startCliStack();
    const result = await deployWithWorkspaces(stack);
    expect(result.approved).toBe(true);
    expect(stack.fly.apps.get('matt-workspaces')).toMatchObject({ org: 'sideboard-stack', network: 'matt-cloud' });
    expect([...stack.fly.apps.get('matt-workspaces')!.secrets.keys()]).toEqual([]);
    expect([...stack.fly.apps.get('matt-host')!.secrets.keys()]).toContain(FLY_TOKEN_ENV);
    const [row] = stack.tokens.rows;
    expect(row!.app).toBe('matt-workspaces');
    expect(row!.expiresAt! - Date.now()).toBeLessThanOrEqual(90 * 24 * 3_600_000);
    expect(row!.expiresAt! - Date.now()).toBeGreaterThan(89 * 24 * 3_600_000);
    // This Mac keeps the id and expiry, never the token.
    expect(readFileSync(macCloudStatePath(stack.dir), 'utf8')).not.toContain(row!.token);
    expect(stack.out.join('\n')).not.toContain(row!.token);
    // The host restarted with the token and the pool config, and its pool calls the workspaces app only.
    await until(() => stack.poolTokens.length > 0, 10_000, 'host restarted with the pool');
    expect(stack.poolTokens.at(-1)).toBe(row!.token);
    expect(stack.tokens.allows(row!.token, 'matt-host')).toBe(false);
    const env = await stack.fly.getMachineEnv('matt-host', stack.fly.apps.get('matt-host')!.machines[0]!.id);
    const config = JSON.parse(env[WORKSPACES_ENV]!);
    expect(config).toMatchObject({ app: 'matt-workspaces', hostAddress: 'matt-host.internal', limits: { maxRunning: 3, maxMachines: 10, maxMachineHours: 300, maxCreatesPerHour: 6 } });
    expect(config.image).toMatch(/sideboard-workspace@sha256:/);
    expect(JSON.stringify(config)).not.toContain('FlyV1');
  });

  it('rotate fly-token revokes the old token, which then gets 401, and the host runs on the new one (S2 check 21, fake fly)', async () => {
    stack = await startCliStack();
    await deployWithWorkspaces(stack);
    const old = stack.tokens.rows[0]!.token;
    const config = readStackConfig(stack.dir)!;
    await rotateFlyToken({ ...stack.deps, tokens: stack.tokens, resolveWorkspaceImage: stack.deps.resolveWorkspaceImage! }, config);
    const fresh = stack.tokens.rows.at(-1)!.token;
    expect(fresh).not.toBe(old);
    expect(stack.tokens.allows(old, 'matt-workspaces')).toBe(false);
    expect(stack.tokens.allows(fresh, 'matt-workspaces')).toBe(true);
    await until(() => stack.poolTokens.at(-1) === fresh, 10_000, 'host on the new token');
  });

  it('status warns 14 days before expiry, and flags every WireGuard peer in a dedicated stack org but none in an existing one (S2 checks 28 and 31, partial: the listing and flags only; creating a peer needs Fly)', async () => {
    stack = await startCliStack();
    await deployWithWorkspaces(stack);
    const config = readStackConfig(stack.dir)!;
    const deps = { ...stack.deps, tokens: stack.tokens };
    expect((await workspacesStatus(deps, config, { dedicatedOrg: true })).problems).toEqual([]);
    const soon = { ...deps, now: () => Date.now() + 90 * 24 * 3_600_000 - TOKEN_WARN_MS + 60_000 };
    expect((await workspacesStatus(soon, config, { dedicatedOrg: true })).problems.join(' ')).toMatch(/rotate fly-token/);
    stack.tokens.peers = [{ name: 'someone-else', region: 'sjc', ip: 'fdaa::9' }];
    const dedicated = await workspacesStatus(deps, config, { dedicatedOrg: true });
    expect(dedicated.peers[0]!.flagged).toBe(true);
    expect(dedicated.problems.join(' ')).toMatch(/WireGuard peer/);
    const shared = await workspacesStatus(deps, config, { dedicatedOrg: false });
    expect(shared.peers[0]!.flagged).toBe(false);
    expect(shared.problems).toEqual([]);
  });

  it('a Mac key is pushed as shared with the Mac unless the person marks it cloud-only, so preview never releases it (§2.5 condition 1)', async () => {
    stack = await startCliStack();
    saveEnvironmentPatch({ ANTHROPIC_API_KEY: canary(), GH_TOKEN: canary() });
    const running = deploy(stack.deps, { waitForApprovalMs: 20_000 });
    await until(() => Boolean(readMacCloudState(stack.dir).execKey), 10_000, 'deploy read the key');
    const agent = stack.agent();
    await agent.start();
    await until(() => agent.status().view.kind === 'approve', 5000, 'approve view');
    // Both go to the cloud; only one is a separate, cloud-only key.
    expect((await agent.approve(['env::ANTHROPIC_API_KEY', 'env::GH_TOKEN'], ['env::ANTHROPIC_API_KEY'])).ok).toBe(true);
    await running;
    const vault = stack.hosts.at(-1)!.host.store.vault().items;
    expect(vault.find((i) => i.name === 'ANTHROPIC_API_KEY')!.cloudOnly).toBe(true);
    expect(vault.find((i) => i.name === 'GH_TOKEN')!.cloudOnly).toBe(false);
    expect(agent.candidates().find((c) => c.id === 'env::GH_TOKEN')!.cloudOnly).toBe(false);
    // A later sync keeps the mark it was pushed with.
    saveEnvironmentPatch({ ANTHROPIC_API_KEY: canary() });
    await agent.syncSecrets();
    expect(stack.hosts.at(-1)!.host.store.vault().items.find((i) => i.name === 'ANTHROPIC_API_KEY')!.cloudOnly).toBe(true);
  });

  it('refuses egress = "full" and "none", and idle_mode = "suspend", in stack.toml during the preview (S2 check 20, cli half) (S2 check 17, cli half)', () => {
    const base = 'name = "abc"\nrelease = "0.1.1"\n[fly]\norg = "o"\n[workspaces]\n';
    expect(() => parseStackConfig(`${base}egress = "full"\n`)).toThrow(/not available in the preview/);
    expect(() => parseStackConfig(`${base}egress = "none"\n`)).toThrow(/not available in the preview/);
    expect(() => parseStackConfig(`${base}idle_mode = "suspend"\n`)).toThrow(/suspend/);
  });
});
