import { readFileSync, writeFileSync } from 'node:fs';
import { Command } from 'commander';
import { afterEach, describe, expect, it } from 'vitest';
import { deploy } from '../../core/src/cloud/cli/deploy.js';
import { stackConfigPath } from '../../core/src/cloud/stack-config.js';
import { workspaceSpriteName } from '../../core/src/cloud/sprites/naming.js';
import { changingCallsSince, changingExecsSince, cliOnSprites } from '../../core/src/cloud/testing/host-review-harness.js';
import { registerCloudCommand, type CloudCliIo } from './cloud-command.js';

/**
 * Every CLI row of docs/system/self-hosted-cloud.md §21.24d, driven through `sideboard cloud …` itself (commander,
 * `registerCloudCommand`, its own config read and deps), against the fake Sprites platform and a local relay. The
 * desktop's and the phone's Lock rows are driven through MacCloudAgent (core: sprites/host-review-4.test.ts).
 */

let cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
  process.exitCode = 0;
});
const track = (fn: () => Promise<void> | void) => void cleanup.push(fn);

type Stack = Awaited<ReturnType<typeof cliOnSprites>>;

/** `sideboard cloud <args>` on this stack, as a person at a terminal who answers `answers` in turn. */
async function cli(c: Stack, args: string[], answers: string[] = []) {
  const out: string[] = [];
  const err: string[] = [];
  const minted: string[] = [];
  const io: CloudCliIo = {
    dir: c.dir,
    flyToken: () => c.server.fake.flyLogin,
    spritesApi: c.server.url,
    relay: () => ({ origin: c.deps.relay.origin, relayUrl: c.deps.relay.relayUrl, accountToken: c.deps.relay.accountToken }),
    tokens: { createDeployToken: async (app) => (minted.push(app), 'FlyV1 fm2_minted'), listTokens: async () => [], revokeToken: async () => {}, listWireguard: async () => [] },
    hostBundle: () => Buffer.from('host bundle'),
    workspaceBundle: () => Buffer.from('workspace bundle'),
    wireguardList: async () => '',
    isTTY: () => true,
    ask: async () => answers.shift() ?? '',
    out: (l) => out.push(l),
    err: (l) => err.push(l),
  };
  const program = new Command().exitOverride();
  registerCloudCommand(program, io);
  const calls = c.server.fake.calls.length;
  const execs = c.execs.length;
  process.exitCode = 0;
  await program.parseAsync(['node', 'sideboard', 'cloud', ...args]);
  const exitCode = Number(process.exitCode ?? 0);
  process.exitCode = 0;
  return { out: out.join('\n'), err: err.join('\n'), exitCode, minted, changing: changingCallsSince(c.server, calls), ran: changingExecsSince(c.execs, execs) };
}

/** A host Sprite of the stack's name that this Mac did not create, with a workspace of the stack's names capped at $5. */
async function foreign(c: Stack): Promise<string> {
  await c.admin.createSprite({ name: 'matt-host' });
  await c.admin.putService('matt-host', 'link', { argv: ['true'], endpoint: { port: 8791, protocol: 'tcp' }, description: 'Sideboard cloud host router: x (release=0.1.392 image=y)' });
  const ws = workspaceSpriteName('matt', '/repo/a', 'op1');
  await c.admin.createSprite({ name: ws });
  await c.admin.updateSprite(ws, { spendLimitCents: 500 });
  await c.admin.createGrant({ id: 'matt-link', service: 'link', sourceLabels: ['matt-all'], targetLabels: ['sprite.sprite:matt-host'] });
  return ws;
}

describe('sideboard cloud, every §21.24d row from the CLI against a host this Mac did not create', () => {
  const ROWS: [string, string[], string[], RegExp | null][] = [
    ['plan', ['plan'], [], null],
    ['status (and its workspaces lines)', ['status'], [], null],
    ['rotate vault-key', ['rotate', 'vault-key'], [], /No cloud host machine to rotate/],
    ['rotate fly-token', ['rotate', 'fly-token'], [], /rotate fly-token is for cloud workspaces on Fly Machines/],
    ['deploy', ['deploy'], [], /matt-host exists .* not this stack's/],
    ['deploy --workspaces', ['deploy', '--workspaces'], [], /matt-host exists .* not this stack's/],
    ['deploy --recover', ['deploy', '--recover'], ['matt'], /deploy --recover is not available for cloud workspaces on Sprites/],
    ['destroy', ['destroy'], ['matt'], /matt-host is not the Sprite this Mac created .*Nothing was deleted/],
  ];
  for (const [row, args, answers, refusal] of ROWS) {
    it(`${row}: changes nothing on the platform`, async () => {
      const c = await cliOnSprites(track);
      const ws = await foreign(c);
      const r = await cli(c, args, answers);
      expect([r.changing, r.ran, r.minted]).toEqual([[], [], []]);
      if (refusal) expect([r.exitCode, r.err]).toEqual([1, expect.stringMatching(refusal)]);
      expect(c.server.fake.get(ws).spendLimitCents).toBe(500);
      expect([c.server.fake.get('matt-host').status, (await c.admin.listGrants()).length]).toEqual(['running', 1]);
    });
  }

  it('rotate fly-token refuses on Sprites before it mints, whatever the host', async () => {
    const c = await cliOnSprites(track);
    const r = await cli(c, ['rotate', 'fly-token']);
    expect([r.exitCode, r.minted, r.changing]).toEqual([1, [], []]);
  });
});

describe('sideboard cloud destroy from the CLI (fourth review, 2 and 4)', () => {
  it('works with an idle_stop that deploy now refuses, and deploy still refuses it', async () => {
    const c = await cliOnSprites(track);
    await deploy(c.deps, { waitForApprovalMs: 0 }); // the stack, as deploy leaves it before approval (the CLI's deploy waits for it)
    const path = stackConfigPath(c.dir);
    writeFileSync(path, readFileSync(path, 'utf8').replace(/idle_stop\s*=\s*"15m"/, 'idle_stop = "30s"'));
    const again = await cli(c, ['deploy']);
    expect([again.exitCode, again.err]).toEqual([1, expect.stringMatching(/idle_stop must be between 1m and 24h/)]);
    const gone = await cli(c, ['destroy'], ['matt']);
    expect([gone.exitCode, gone.err]).toEqual([0, '']);
    expect(gone.out).toMatch(/Destroyed matt-host\. The relay forgot the cloud device/);
    expect(c.server.fake.sprites.has('matt-host')).toBe(false);
  });

  it('with no host Sprite and no record of deploying, deletes nothing on Sprites', async () => {
    const c = await cliOnSprites(track);
    const ws = workspaceSpriteName('matt', '/repo/a', 'op1');
    await c.admin.createSprite({ name: ws });
    await c.admin.createGrant({ id: 'matt-link', service: 'link', sourceLabels: ['matt-all'], targetLabels: ['sprite.sprite:elsewhere'] });
    const r = await cli(c, ['destroy'], ['matt']);
    expect([r.exitCode, r.changing]).toEqual([0, []]);
    expect(r.out).toMatch(/Nothing on Sprites was deleted/);
    expect([c.server.fake.sprites.has(ws), (await c.admin.listGrants()).length]).toEqual([true, 1]);
  });
});
