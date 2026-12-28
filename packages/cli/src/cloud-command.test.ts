import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deploy } from '../../core/src/cloud/cli/deploy.js';
import { stackConfigPath } from '../../core/src/cloud/stack-config.js';
import { workspaceSpriteName } from '../../core/src/cloud/sprites/naming.js';
import { readMacCloudState, updateMacCloudState } from '../../core/src/cloud/mac-state.js';
import { until } from '../../core/src/cloud/testing/cloud-stack.js';
import { changingCallsSince, changingExecsSince, cliOnSprites } from '../../core/src/cloud/testing/host-review-harness.js';
import { registerCloudCommand, type CloudCliIo } from './cloud-command.js';
import { CLI_VERSION } from './version.js';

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
async function cli(c: Stack, args: string[], answers: string[] = [], patch: Partial<CloudCliIo> = {}) {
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
    ...patch,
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

/** The host-access tokens a command left live on the platform. */
const liveAccess = async (c: Stack) => (await c.admin.listTokens()).filter((t) => t.description.startsWith('sideboard matt host access') && !t.revoked);

describe('what a deploy leaves behind, and how it says it ended', () => {
  it('a failed deploy revokes the host-access token it minted', async () => {
    const c = await cliOnSprites(track);
    let reads = 0;
    // The host is created (which mints the token), then the bundle cannot be read.
    const r = await cli(c, ['deploy'], [], {
      hostBundle: () => {
        reads += 1;
        throw new Error('no bundle');
      },
    });
    expect([r.exitCode, r.err, reads > 0]).toEqual([1, 'no bundle', true]);
    expect(c.server.fake.calls.some((call) => JSON.stringify(call).includes('/tokens'))).toBe(true);
    expect(await liveAccess(c)).toEqual([]);
    expect(r.out).not.toContain('Deploy complete');
  });

  it('an interrupted deploy revokes it too, and mints no other', async () => {
    const c = await cliOnSprites(track);
    let interrupt: (signal: NodeJS.Signals) => void = () => {};
    const exits: number[] = [];
    const running = cli(c, ['deploy'], [], { onInterrupt: (h) => ((interrupt = h), () => {}), exit: (code) => void exits.push(code) });
    await until(() => Boolean(readMacCloudState(c.dir).execKey), 20_000, 'deploy is waiting for approval');
    expect((await liveAccess(c)).length).toBe(1);
    interrupt('SIGINT');
    const r = await running;
    expect(r.err).toContain('Interrupted. Revoking this command’s Sprites token first…');
    await until(() => exits.length > 0, 5000, 'exit');
    expect(exits).toEqual([130]);
    expect(await liveAccess(c)).toEqual([]);
  }, 40_000);

  it('an interrupt during the last revoke waits for it before exiting', async () => {
    const c = await cliOnSprites(track);
    let release = () => {};
    const held = new Promise<void>((done) => (release = done));
    let revoking = false;
    const real = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      if (init?.method === 'DELETE' && String(input).includes('/v1/tokens/')) {
        revoking = true;
        await held;
      }
      return real(input, init);
    });
    track(() => spy.mockRestore());
    let interrupt: (signal: NodeJS.Signals) => void = () => {};
    const exits: number[] = [];
    const running = cli(c, ['plan'], [], { onInterrupt: (h) => ((interrupt = h), () => {}), exit: (code) => void exits.push(code) });
    await until(() => revoking, 20_000, 'the command is revoking its token');
    interrupt('SIGINT');
    await new Promise((done) => setTimeout(done, 200));
    expect(exits).toEqual([]);
    release();
    await running;
    await until(() => exits.length > 0, 5000, 'exit');
    expect(exits).toEqual([130]);
    expect(await liveAccess(c)).toEqual([]);
  }, 40_000);

  it('ends with "Deploy complete — next: …" once the host is approved, and not before', async () => {
    const c = await cliOnSprites(track);
    await deploy(c.deps, { waitForApprovalMs: 0 });
    updateMacCloudState((s) => ({ ...s, ownerBound: { relayAckAt: Date.now() } as NonNullable<typeof s.ownerBound> }), c.dir);
    const held = (await liveAccess(c)).length; // the harness's own session, from the deploy above
    const r = await cli(c, ['deploy']);
    expect([r.exitCode, r.err]).toEqual([0, '']);
    expect(r.out.split('\n').at(-1)).toBe('Deploy complete — next: sideboard cloud deploy --workspaces, for cloud workspaces.');
    expect(await liveAccess(c)).toHaveLength(held);
  });

  it('status explains flyctl’s own Sprites token and does not count it as a problem; a stranger’s is one', async () => {
    const c = await cliOnSprites(track);
    c.server.fake.orgToken('flyctl');
    c.server.fake.orgToken('someone else');
    const r = await cli(c, ['status']);
    expect(r.out).toMatch(/^Sprites org token "flyctl" \(\w+\) is the one the `fly sprites` command makes/m);
    expect(r.out).not.toMatch(/Problem: .*"flyctl"/);
    expect(r.out).toMatch(/Problem: Unexpected Sprites org token "someone else"/);
  });
});

describe('sideboard cloud upgrade from the CLI', () => {
  it('is a person’s command, needs an approved host, and is what status names when the host is behind', async () => {
    const c = await cliOnSprites(track);
    await deploy(c.deps, { waitForApprovalMs: 0 });
    const tool = await cli(c, ['upgrade'], [], { isTTY: () => false });
    expect([tool.exitCode, tool.changing, tool.ran]).toEqual([1, [], []]);
    expect(tool.err).toMatch(/terminal/);
    const early = await cli(c, ['upgrade']);
    expect([early.exitCode, early.ran]).toEqual([1, []]);
    expect(early.err).toMatch(/has not approved this cloud host|relay no longer lists/);
    const status = await cli(c, ['status']);
    expect(status.out).toContain('release 0.1.392');
    expect(status.out).toContain(`Your cloud host is behind this CLI (${CLI_VERSION}): run sideboard cloud upgrade.`);
  }, 40_000);
});

describe('sideboard cloud init from the CLI', () => {
  it('needs only a name when the Fly token has one org, which Sprites takes too', async () => {
    const c = await cliOnSprites(track);
    rmSync(stackConfigPath(c.dir));
    // The stack's fake Fly, as a login with a single org.
    const oneOrg = Object.assign(Object.create(c.stack.fly) as typeof c.stack.fly, { whoami: async () => ({ orgs: ['sideboard-stack'] }) });
    const r = await cli(c, ['init', '--name', 'fresh'], [], { fly: () => oneOrg });
    expect([r.err, r.exitCode]).toEqual(['', 0]);
    const written = readFileSync(stackConfigPath(c.dir), 'utf8');
    expect(written).toMatch(/org\s+= "sideboard-stack"/);
    expect(r.out).toContain('Sprites org: sideboard-stack.');
    expect((await c.admin.listTokens()).filter((t) => t.description.startsWith('sideboard fresh init') && !t.revoked)).toEqual([]);
  });
});
