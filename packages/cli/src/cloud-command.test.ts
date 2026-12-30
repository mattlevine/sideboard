import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { deploy } from '../../core/src/cloud/cli/deploy.js';
import { stackConfigPath } from '../../core/src/cloud/stack-config.js';
import { workspaceSpriteName } from '../../core/src/cloud/sprites/naming.js';
import { readMacCloudState, updateMacCloudState } from '../../core/src/cloud/mac-state.js';
import { until } from '../../core/src/cloud/testing/cloud-stack.js';
import { changingCallsSince, changingExecsSince, cliOnSprites } from '../../core/src/cloud/testing/host-review-harness.js';
import { BUNDLE_DIGEST_LABEL, defaultCloudCliIo, fetchReleaseBundle, registerCloudCommand, type BundleSources, type CloudCliIo } from './cloud-command.js';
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

const sha = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

type Published = {
  /** The asset on the GitHub Release; absent: not attached. */
  asset?: Buffer;
  /** The digest the image's label records; null: an image with no label. Absent: the asset's own. */
  label?: string | null;
  noImage?: boolean;
};

/**
 * GitHub's release downloads and GHCR, as far as the fetch reads them: an anonymous pull token, an index with an
 * amd64 manifest beside the provenance one, its config blob, and downloads that redirect to storage.
 */
async function releaseServer(published: Record<string, Published>): Promise<BundleSources & { seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(req.url!, 'http://x');
    seen.push(url.pathname);
    const send = (status: number, body: unknown = '') => res.writeHead(status).end(Buffer.isBuffer(body) ? body : JSON.stringify(body));
    const redirect = (to: string) => res.writeHead(302, { location: to }).end();
    if (url.pathname === '/token') return send(200, { token: 'anon' });
    const [, root, ...rest] = url.pathname.split('/');
    if (root === 'download') {
      const [tag, asset] = rest as [string, string];
      return published[`${tag.slice(1)}/${asset}`]?.asset ? redirect(`/storage/${tag}/${asset}`) : send(404, 'Not Found');
    }
    if (root === 'storage') return send(200, published[`${rest[0]!.slice(1)}/${rest[1]}`]!.asset);
    // /v2/mattlevine/<image>/(manifests|blobs)/<ref>
    const [, image, what, ref] = rest as [string, string, string, string];
    if (req.headers.authorization !== 'Bearer anon') return send(401);
    const asset = `${image}-bundle.tgz`;
    if (what === 'blobs') {
      const p = published[`${ref.slice('sha256:cfg-'.length)}/${asset}`]!;
      const label = p.label === undefined ? sha(p.asset!) : p.label;
      return send(200, { config: { Labels: label ? { [BUNDLE_DIGEST_LABEL]: label } : {} } });
    }
    if (ref.startsWith('sha256:amd64-')) return send(200, { config: { digest: `sha256:cfg-${ref.slice('sha256:amd64-'.length)}` } });
    const p = published[`${ref}/${asset}`];
    if (!p || p.noImage) return send(404);
    return send(200, { manifests: [{ digest: `sha256:amd64-${ref}`, platform: { os: 'linux', architecture: 'amd64' } }, { digest: 'sha256:provenance', platform: { os: 'unknown', architecture: 'unknown' } }] });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  track(() => new Promise<void>((done) => void server.close(() => done())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { releases: `${base}/download`, registry: base, seen };
}

const HOST_ASSET = 'sideboard-cloud-host-bundle.tgz';
const WORKSPACE_ASSET = 'sideboard-workspace-bundle.tgz';

/** Neither bundle named in the environment, whatever the person running the tests exports; no progress lines. */
function noBundleEnv(): void {
  vi.stubEnv('SIDEBOARD_SPRITES_BUNDLE', '');
  vi.stubEnv('SIDEBOARD_SPRITES_HOST_BUNDLE', '');
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  track(() => {
    log.mockRestore();
    vi.unstubAllEnvs();
  });
}

/** The parts of a host bundle written to a Sprite. */
const uploads = (c: Stack) => c.server.fake.writes.filter((w) => w.path.startsWith('/tmp/sideboard-cloud-host.tgz.part'));

describe('the release bundles deploy and upgrade fetch', () => {
  it('downloads each app’s bundle of the release asked for, matched to its image’s label, once', async () => {
    noBundleEnv();
    const from = await releaseServer({
      [`0.2.0/${HOST_ASSET}`]: { asset: Buffer.from('the host bundle') },
      [`0.2.0/${WORKSPACE_ASSET}`]: { asset: Buffer.from('the workspace bundle') },
    });
    const io = defaultCloudCliIo(from);
    expect(String(await io.hostBundle('0.2.0'))).toBe('the host bundle');
    expect(String(await io.workspaceBundle('0.2.0'))).toBe('the workspace bundle');
    expect(String(await io.hostBundle('0.2.0'))).toBe('the host bundle');
    expect(from.seen.filter((path) => path.startsWith('/download/'))).toEqual([`/download/v0.2.0/${HOST_ASSET}`, `/download/v0.2.0/${WORKSPACE_ASSET}`]);
  });

  it('refuses a download that does not match the digest its image records', async () => {
    const expected = sha('the host bundle');
    const from = await releaseServer({ [`0.2.0/${HOST_ASSET}`]: { asset: Buffer.from('another bundle'), label: expected } });
    await expect(fetchReleaseBundle('host', '0.2.0', from)).rejects.toThrow(
      `The downloaded ${HOST_ASSET} of v0.2.0 does not match the digest its image records, so it was not used. Expected sha256 ${expected}, got ${sha('another bundle')}.\nOr build it from source at v0.2.0 and set SIDEBOARD_SPRITES_HOST_BUNDLE`,
    );
  });

  it('says what is missing, and how to build it instead', async () => {
    const from = await releaseServer({
      [`0.2.0/${WORKSPACE_ASSET}`]: { label: sha('not attached') },
      [`0.1.403/${WORKSPACE_ASSET}`]: { asset: Buffer.from('unrecorded'), label: null },
    });
    const source = (v: string) => `\nOr build it from source at v${v} and set SIDEBOARD_SPRITES_BUNDLE (docs/cloud-preview.md, Deploy).`;
    await expect(fetchReleaseBundle('workspace', '0.2.0', from)).rejects.toThrow(`Release v0.2.0 has no ${WORKSPACE_ASSET}. It is attached after the app is published: try again, or see the release on GitHub.${source('0.2.0')}`);
    // A release from before the bundles: its image has no label, and nothing is downloaded.
    await expect(fetchReleaseBundle('workspace', '0.1.403', from)).rejects.toThrow(`Release 0.1.403 records no workspace bundle. Releases started carrying the bundles after 0.1.403.${source('0.1.403')}`);
    expect(from.seen.filter((path) => path.includes('v0.1.403'))).toEqual([]);
    await expect(fetchReleaseBundle('workspace', '9.9.9', from)).rejects.toThrow(/There is no workspace image for release 9\.9\.9 on mattlevine\/sideboard-workspace\./);
    await expect(fetchReleaseBundle('workspace', '../x', from)).rejects.toThrow('Not a release version: ../x');
  });

  it('says which server it could not reach', async () => {
    const gone = { releases: 'http://127.0.0.1:1/download', registry: 'http://127.0.0.1:1' };
    await expect(fetchReleaseBundle('host', '0.2.0', gone)).rejects.toThrow(/^Could not reach 127\.0\.0\.1:1 \(.+\)\.\nOr build it from source at v0\.2\.0/);
  });

  it('takes the bundle the environment names instead, and asks no server', async () => {
    noBundleEnv();
    const from = await releaseServer({});
    const dir = mkdtempSync(join(tmpdir(), 'sb-bundles-'));
    track(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(join(dir, 'host.tgz'), 'host from source');
    writeFileSync(join(dir, 'workspace.tgz'), 'workspace from source');
    vi.stubEnv('SIDEBOARD_SPRITES_HOST_BUNDLE', join(dir, 'host.tgz'));
    vi.stubEnv('SIDEBOARD_SPRITES_BUNDLE', join(dir, 'workspace.tgz'));
    const io = defaultCloudCliIo(from);
    expect(String(await io.hostBundle('0.2.0'))).toBe('host from source');
    expect(String(await io.workspaceBundle('0.2.0'))).toBe('workspace from source');
    expect(from.seen).toEqual([]);
  });

  it('deploy puts the stack release’s own bundle on the host', async () => {
    noBundleEnv();
    const c = await cliOnSprites(track);
    // The harness's stack.toml asks for 0.1.392.
    const from = await releaseServer({ [`0.1.392/${HOST_ASSET}`]: { asset: Buffer.from('released host bundle') } });
    let interrupt: (signal: NodeJS.Signals) => void = () => {};
    const running = cli(c, ['deploy'], [], { hostBundle: defaultCloudCliIo(from).hostBundle, onInterrupt: (h) => ((interrupt = h), () => {}), exit: () => {} });
    await until(() => Boolean(readMacCloudState(c.dir).execKey), 20_000, 'deploy is waiting for approval');
    expect(readMacCloudState(c.dir).stack?.image).toBe(`sideboard-cloud-host-bundle@sha256:${sha('released host bundle')}`);
    expect(Buffer.from(uploads(c).map((w) => w.data).join(''), 'base64').toString()).toBe('released host bundle');
    interrupt('SIGINT');
    await running;
  }, 40_000);

  it('deploy puts nothing on the host when the download does not match', async () => {
    noBundleEnv();
    const c = await cliOnSprites(track);
    const from = await releaseServer({ [`0.1.392/${HOST_ASSET}`]: { asset: Buffer.from('swapped'), label: sha('released host bundle') } });
    const r = await cli(c, ['deploy'], [], { hostBundle: defaultCloudCliIo(from).hostBundle });
    expect(r.exitCode).toBe(1);
    expect(r.err).toContain('does not match the digest its image records');
    // The Sprite and its settings are made by then; the refused code is never uploaded or set up.
    expect(uploads(c)).toEqual([]);
    expect(readMacCloudState(c.dir).stack?.image).toBeUndefined();
    expect(await liveAccess(c)).toEqual([]);
  });
});
