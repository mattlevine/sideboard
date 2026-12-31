import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { constants } from 'node:os';
import { createInterface } from 'node:readline';
import type { Command } from 'commander';
import {
  cloudAdoptMachine,
  cloudDeploy,
  cloudDestroy,
  cloudRecover,
  cloudRecords,
  cloudInit,
  cloudPlan,
  cloudRotateFlyToken,
  cloudRotateVaultKey,
  cloudStatus,
  cloudUpgrade,
  cloudWorkspacesStatus,
  compareReleases,
  FlyctlTokens,
  FlyHttp,
  hostAccessDescription,
  hostBundleImage,
  macBirthRecord,
  macCloudDir,
  mintOrgToken,
  orgSession,
  readStackConfig,
  SpritesHostFly,
  SpritesHttp,
  loadAppSettings,
  remoteAccountHttpOrigin,
  remoteRelayUrl,
  resolveCloudHostImage,
  resolveWorkspaceImage,
  SPRITES_ORG_HOW,
  type CloudCliDeps,
  type StackConfigReadOptions,
} from '@sideboard-ai/core';
import { CLI_VERSION } from './version.js';

/**
 * `sideboard cloud` (docs/system/self-hosted-cloud.md §9.1): the self-hosted
 * cloud host on Fly. The stack uses this Mac's relay and its signed-in account
 * (Settings → Remote). Fly calls use the person's own token: FLY_API_TOKEN, or
 * `fly auth token`. `deploy`, `upgrade`, `rotate` and `destroy` are human-only:
 * they run only from a terminal, never from an agent or a tool.
 */

function defaultFlyToken(): string {
  const fromEnv = process.env.FLY_API_TOKEN?.trim();
  if (fromEnv) return fromEnv;
  for (const bin of ['fly', 'flyctl']) {
    try {
      const out = execFileSync(bin, ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).trim();
      if (out) return out.split('\n').pop()!.trim();
    } catch {
      // try the next name
    }
  }
  throw new Error('No Fly token. Run `fly auth login`, or set FLY_API_TOKEN for this command.');
}

/**
 * Sprites (§21.3, §21.24): the two bundles (`pnpm deploy --prod` of apps/workspace and apps/cloud-host, as .tgz).
 * The release workflow attaches them to the GitHub Release and records each one's sha256 as a label of the same
 * app's image on GHCR (.github/workflows/release.yml). A bundle runs on a host that holds keys, so a downloaded one is used only when it
 * matches that label: the digest comes from the registry, never from the download. SIDEBOARD_SPRITES_BUNDLE and
 * SIDEBOARD_SPRITES_HOST_BUNDLE name a bundle built from source instead, and win.
 */
const BUNDLES = {
  workspace: { what: 'workspace', asset: 'sideboard-workspace-bundle.tgz', repo: 'mattlevine/sideboard-workspace', env: 'SIDEBOARD_SPRITES_BUNDLE' },
  host: { what: 'cloud host', asset: 'sideboard-cloud-host-bundle.tgz', repo: 'mattlevine/sideboard-cloud-host', env: 'SIDEBOARD_SPRITES_HOST_BUNDLE' },
};
/** The image label the release workflow writes. */
export const BUNDLE_DIGEST_LABEL = 'build.sideboard.bundle-sha256';

export type BundleSources = { releases: string; registry: string };
const BUNDLE_SOURCES: BundleSources = { releases: 'https://github.com/mattlevine/sideboard/releases/download', registry: 'https://ghcr.io' };

const MANIFEST_TYPES = 'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json, application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json';

type Manifest = { manifests?: { digest: string; platform?: { os?: string; architecture?: string } }[]; config?: { digest?: string } };

async function get(url: string, timeoutMs: number, headers: Record<string, string> = {}): Promise<{ status: number; bytes: Buffer }> {
  try {
    const res = await fetch(url, { headers, signal: AbortSignal.timeout(timeoutMs) });
    return { status: res.status, bytes: Buffer.from(await res.arrayBuffer()) };
  } catch (err) {
    const cause = err instanceof Error && err.cause instanceof Error ? err.cause.message : err instanceof Error ? err.message : String(err);
    throw new Error(`Could not reach ${new URL(url).host} (${cause}).`);
  }
}

/** The bundle's sha256 as the release's image records it, or why there is none. */
async function publishedDigest(repo: string, what: string, release: string, registry: string): Promise<string> {
  const json = async <T>(url: string, headers?: Record<string, string>): Promise<T> => {
    const r = await get(url, 30_000, headers);
    if (r.status === 404) throw new Error(`There is no ${what} image for release ${release} on ${repo}.`);
    if (r.status !== 200) throw new Error(`The image registry answered HTTP ${r.status} for ${repo}.`);
    return JSON.parse(r.bytes.toString('utf8')) as T;
  };
  const { token } = await json<{ token?: string }>(`${registry}/token?scope=repository:${repo}:pull`);
  const auth = { Authorization: `Bearer ${token ?? ''}` };
  const manifest = (ref: string) => json<Manifest>(`${registry}/v2/${repo}/manifests/${ref}`, { ...auth, Accept: MANIFEST_TYPES });
  let found = await manifest(release);
  // A build with provenance pushes an index; the bundles are amd64.
  const amd64 = found.manifests?.find((m) => m.platform?.os === 'linux' && m.platform.architecture === 'amd64');
  if (amd64) found = await manifest(amd64.digest);
  const config = found.config?.digest;
  const labels = config ? (await json<{ config?: { Labels?: Record<string, string> } }>(`${registry}/v2/${repo}/blobs/${config}`, auth)).config?.Labels : undefined;
  const digest = labels?.[BUNDLE_DIGEST_LABEL];
  if (!digest || !/^[0-9a-f]{64}$/.test(digest)) throw new Error(`Release ${release} records no ${what} bundle. Releases started carrying the bundles after 0.1.403.`);
  return digest;
}

/** A release's own bundle, downloaded and matched against the digest its image records. Refused otherwise. */
export async function fetchReleaseBundle(kind: keyof typeof BUNDLES, release: string, from: BundleSources = BUNDLE_SOURCES): Promise<Buffer> {
  const b = BUNDLES[kind];
  if (!/^\d+\.\d+\.\d+$/.test(release)) throw new Error(`Not a release version: ${release}`);
  try {
    const expected = await publishedDigest(b.repo, b.what, release, from.registry);
    const r = await get(`${from.releases}/v${release}/${b.asset}`, 15 * 60_000);
    if (r.status === 404) throw new Error(`Release v${release} has no ${b.asset}. It is attached after the app is published: try again, or see the release on GitHub.`);
    if (r.status !== 200) throw new Error(`GitHub answered HTTP ${r.status} for ${b.asset} of v${release}.`);
    const got = createHash('sha256').update(r.bytes).digest('hex');
    if (got !== expected) throw new Error(`The downloaded ${b.asset} of v${release} does not match the digest its image records, so it was not used. Expected sha256 ${expected}, got ${got}.`);
    return r.bytes;
  } catch (err) {
    throw new Error(`${err instanceof Error ? err.message : String(err)}\nOr build it from source at v${release} and set ${b.env} (docs/cloud-preview.md, Deploy).`);
  }
}

/** The bundle the environment names, else the release's own, downloaded once per command. */
function bundleSource(kind: keyof typeof BUNDLES, from: BundleSources): (release: string) => Promise<Buffer> {
  const fetched = new Map<string, Promise<Buffer>>();
  return async (release) => {
    const path = process.env[BUNDLES[kind].env]?.trim();
    if (path) return readFileSync(path);
    let bytes = fetched.get(release);
    if (!bytes) {
      console.log(`Downloading the ${BUNDLES[kind].what} bundle of release ${release}…`);
      fetched.set(release, (bytes = fetchReleaseBundle(kind, release, from)));
    }
    return bytes;
  };
}

/**
 * Everything the cloud commands take from this Mac and the outside world. Production uses `defaultCloudCliIo()`; the
 * entry-point tests (cloud-command.test.ts) pass a temp config dir, the fake Sprites API and a local relay, and drive
 * the same commander wiring, so what each command reads, and how strictly, is what ships.
 */
export type CloudCliIo = {
  /** `~/.sideboard/cloud` (stack.toml and state.json). */
  dir: string;
  flyToken(): string;
  /** The Sprites API base; the real one by default. */
  spritesApi?: string;
  relay(): { origin: string; relayUrl: string; accountToken: string };
  /** Fly (a Machines stack's host); the real Machines API by default. */
  fly?(token: string): CloudCliDeps['fly'];
  tokens?: CloudCliDeps['tokens'];
  hostBundle(release: string): Buffer | Promise<Buffer>;
  workspaceBundle(release: string): Buffer | Promise<Buffer>;
  wireguardList(org: string): Promise<string>;
  isTTY(): boolean;
  ask(question: string): Promise<string>;
  out(line: string): void;
  err(line: string): void;
  /** Call `handler` once if the command is interrupted (Ctrl-C, a closed terminal); returns the unsubscribe. */
  onInterrupt?(handler: (signal: NodeJS.Signals) => void): () => void;
  exit?(code: number): void;
};

const INTERRUPTS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

export function defaultCloudCliIo(bundles: BundleSources = BUNDLE_SOURCES): CloudCliIo {
  return {
    dir: macCloudDir(),
    flyToken: defaultFlyToken,
    relay: () => {
      const integrations = loadAppSettings().integrations;
      const relayUrl = remoteRelayUrl(integrations.remoteRelayUrl);
      return { origin: remoteAccountHttpOrigin(relayUrl), relayUrl, accountToken: integrations.remoteAccountToken?.trim() ?? '' };
    },
    hostBundle: bundleSource('host', bundles),
    workspaceBundle: bundleSource('workspace', bundles),
    wireguardList: async (org) => execFileSync('fly', ['wireguard', 'list', org], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 }),
    isTTY: () => Boolean(process.stdin.isTTY && process.stdout.isTTY),
    ask: (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      return new Promise((resolve) => rl.question(question, (answer) => {
        rl.close();
        resolve(answer.trim());
      }));
    },
    out: (line) => console.log(line),
    err: (line) => console.error(line),
    // `once`: a second Ctrl-C meets no handler, and ends the process at once.
    onInterrupt: (handler) => {
      for (const s of INTERRUPTS) process.once(s, handler);
      return () => INTERRUPTS.forEach((s) => process.off(s, handler));
    },
    exit: (code) => process.exit(code),
  };
}

function spritesDeps(io: CloudCliIo): NonNullable<CloudCliDeps['sprites']> {
  return {
    flyLoginToken: async () => io.flyToken(),
    mintOrgToken: (fly, org, description) => mintOrgToken(fly, org, description, io.spritesApi),
    api: (token) => new SpritesHttp(token, io.spritesApi),
    bundle: async (release) => io.workspaceBundle(release),
    wireguardList: (org) => io.wireguardList(org),
  };
}

/**
 * One command's dependencies. `teardown` (fourth review, 4): `destroy` reads stack.toml leniently here too, as the
 * core path does, so a setting only `deploy` uses (an old `idle_stop`) never blocks it.
 */
function cliDeps(io: CloudCliIo, openHosts: SpritesHostFly[], opts: StackConfigReadOptions = {}): CloudCliDeps {
  const config = readStackConfig(io.dir, opts);
  // A Sprites stack's host is a Sprite (§21.24): the host's deploy, status and destroy drive it through the same calls.
  const onSprites = config?.workspaces.provider === 'sprites' && config.sprites.org ? config : null;
  const host = onSprites
    ? new SpritesHostFly({
        stack: onSprites.name,
        flyOrg: onSprites.fly.org,
        spendLimitCents: onSprites.sprites.spendLimitCents,
        birth: macBirthRecord(io.dir),
        spritesOrg: onSprites.sprites.org,
        admin: () => orgSession((description) => mintOrgToken(io.flyToken(), onSprites.sprites.org, description, io.spritesApi), (t) => new SpritesHttp(t, io.spritesApi), hostAccessDescription(onSprites.name)),
        hostBundle: async (release) => io.hostBundle(release),
      })
    : null;
  if (host) openHosts.push(host);
  return {
    fly: host ?? (io.fly ? io.fly(io.flyToken()) : new FlyHttp(io.flyToken())),
    relay: io.relay(),
    resolveImage: host ? async (release) => hostBundleImage(await io.hostBundle(release)) : (release) => resolveCloudHostImage(release),
    tokens: io.tokens ?? new FlyctlTokens(),
    resolveWorkspaceImage: (release) => resolveWorkspaceImage(release),
    sprites: spritesDeps(io),
    dir: io.dir,
    out: (line) => io.out(line),
  };
}

export function registerCloudCommand(program: Command, io: CloudCliIo = defaultCloudCliIo()): void {
  /** Host Sprites this command opened: each holds a short-lived org token that `run` revokes when the command ends. */
  const openHosts: SpritesHostFly[] = [];
  const deps = (opts?: StackConfigReadOptions) => cliDeps(io, openHosts, opts);
  const humanOnly = (name: string): void => {
    if (!io.isTTY()) throw new Error(`sideboard cloud ${name} is human-only: run it yourself in a terminal.`);
  };
  const ask = (question: string) => io.ask(question);
  // Hosts stay listed once closed: an interrupt during the last revoke must find them, and wait for it.
  const closeHosts = async (interrupted = false) => {
    for (const h of openHosts) await (interrupted ? h.end() : h.close()).catch((err: unknown) => io.err(`Revoking the host Sprite's access token failed (${err instanceof Error ? err.message : String(err)}); status flags it.`));
  };
  /** Runs a command, then revokes its host tokens however it ended. A line `fn` returns is printed last. */
  const run = (fn: () => Promise<string | void>): (() => Promise<void>) => async () => {
    let last: string | void = undefined;
    // A command killed part-way never reaches `finally`, which would leave its Sprites org token live.
    const off = io.onInterrupt?.((signal) => {
      io.err('Interrupted. Revoking this command’s Sprites token first…');
      void closeHosts(true).finally(() => io.exit?.(128 + constants.signals[signal]));
    });
    try {
      last = await fn();
    } catch (err) {
      io.err(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    } finally {
      await closeHosts();
      off?.();
    }
    if (last) io.out(last);
  };
  const cloud = program.command('cloud').description('Your self-hosted cloud host on Fly (preview)');
  cloud
    .command('init')
    .description('Write ~/.sideboard/cloud/stack.toml and print the plan and estimate')
    .requiredOption('--name <name>', 'stack name: <name>-host on network <name>-cloud')
    .option('--org <slug>', 'Fly org, or "personal"; default: the only one your token can use (a dedicated org for the stack is recommended)')
    .option('--region <region>', 'Fly region', 'sjc')
    .option('--sprites-org <slug>', `Sprites org slug for cloud workspaces; default: the Fly org's, if Sprites takes it (${SPRITES_ORG_HOW})`)
    .option('--release <version>', 'Sideboard release for the cloud host image')
    .action((opts: { name: string; org?: string; region: string; spritesOrg?: string; release?: string }) =>
      run(async () => {
        const identity = io.fly ? io.fly(io.flyToken()) : new FlyHttp(io.flyToken());
        await cloudInit({ ...deps(), identity }, { name: opts.name, org: opts.org, region: opts.region, release: opts.release ?? CLI_VERSION, ...(opts.spritesOrg ? { spritesOrg: opts.spritesOrg } : {}) });
      })(),
    );
  cloud.command('plan').description('Desired against actual; changes nothing').action(run(async () => void (await cloudPlan(deps()))));
  cloud
    .command('deploy')
    .description('Create or converge the cloud host, then approve it on this Mac (human-only)')
    .option('--re-pair', 'replace the one-time owner secret (only before the first approval)')
    .option('--workspaces', 'also create the workspaces app and its 90-day token (cloud workspaces preview)')
    .option('--recover', 'the cloud host is lost: collect and verify the evidence, fence it, deploy a new one, re-adopt workspaces (§18.5); a re-run resumes')
    .option('--adopt [machine]', 'with --recover: adopt one quarantined workspace machine by hand; with no machine, resume the recovery')
    .option('--checkpoints <file>', 'with --recover: other devices’ exported ledger checkpoints (JSON); without every enrolled device’s, nothing is re-adopted automatically')
    .action((opts: { rePair?: boolean; workspaces?: boolean; recover?: boolean; adopt?: string | boolean; checkpoints?: string }) =>
      run(async () => {
        humanOnly('deploy');
        if (opts.recover && typeof opts.adopt === 'string') return void (await cloudAdoptMachine(deps(), opts.adopt));
        if (opts.recover) {
          const confirm = await ask('This deletes the old cloud host app, revokes its workspaces-app tokens and signs the final Lock for it, after saving the evidence. Type the stack name to recover: ');
          const clients = opts.checkpoints ? (JSON.parse(readFileSync(opts.checkpoints, 'utf8')) as Parameters<typeof cloudRecover>[1]['clients']) : undefined;
          return void (await cloudRecover(deps() as Parameters<typeof cloudRecover>[0], { confirm: confirm.trim(), ...(clients ? { clients } : {}) }));
        }
        const done = await cloudDeploy(deps(), { rePair: Boolean(opts.rePair), workspaces: Boolean(opts.workspaces) });
        // Not approved yet: `deploy` has said what is left, and it is not complete.
        if (!done.approved) return;
        return opts.workspaces
          ? 'Deploy complete — next: sign in under Settings → Cloud on this Mac (Claude, and ChatGPT for Codex), if you have not.'
          : 'Deploy complete — next: sideboard cloud deploy --workspaces, for cloud workspaces.';
      })(),
    );
  cloud
    .command('upgrade')
    .description('Move your cloud host to this release, keeping its keys, approval, data and workspaces (human-only)')
    .option('--to <release>', 'another release than this CLI’s')
    .option('--force', 'go ahead while cloud turns run: they can be terminated, and any that survive lose MCP servers and GitHub pushes until their next turn')
    .action((opts: { to?: string; force?: boolean }) =>
      run(async () => {
        humanOnly('upgrade');
        await cloudUpgrade(deps(), { release: opts.to ?? CLI_VERSION, force: Boolean(opts.force) });
        return 'Upgrade complete.';
      })(),
    );
  cloud
    .command('status')
    .description('Health, the pairing code re-read through Fly exec, relay state; finishes an interrupted approval')
    .option('--json', 'print JSON')
    .action((opts: { json?: boolean }) =>
      run(async () => {
        const d = deps();
        const s = await cloudStatus(d);
        const ws = await cloudWorkspacesStatus(d).catch(() => null);
        if (ws) s.problems.push(...ws.problems);
        if (opts.json) {
          io.out(JSON.stringify({ ...s, workspaces: ws }, null, 2));
          return;
        }
        if (ws) {
          io.out(`Workspaces token expires ${ws.tokenExpiresAt ? new Date(ws.tokenExpiresAt).toISOString().slice(0, 10) : 'unknown'}`);
          for (const p of ws.peers) io.out(`WireGuard peer ${p.name} (${p.region})${p.flagged ? ' — not the stack’s; remove it' : ''}`);
        }
        io.out(`${s.app}: ${s.machine ? s.machine.state : 'no machine'} · release ${s.hostRelease ?? s.release}`);
        if (s.hostRelease && compareReleases(s.hostRelease, CLI_VERSION) < 0) io.out(`Your cloud host is behind this CLI (${CLI_VERSION}): run sideboard cloud upgrade.`);
        if (s.code) io.out(`Code ${s.code}${s.keyMatches === false ? ' (does NOT match the key this Mac pinned)' : ''}`);
        if (s.relay) io.out(`Relay: ${s.relay.online ? 'online' : 'offline'}, ${s.relay.ownerBound ? 'approved' : 'waiting for approval'}`);
        io.out(`Owner secret: ${s.ownerSecret}`);
        io.out(s.automations.setUp ? 'Cloud automations: set up.' : `Cloud automations: not available. ${s.automations.why}`);
        for (const p of s.problems) io.out(`Problem: ${p}`);
        if (s.problems.length > 0) process.exitCode = 2;
      })(),
    );
  cloud
    .command('records')
    .description('As JSON, what this Mac holds: the audit copy, when it was synced, hosts and devices. Reads local files only')
    .option('--since <seq>', 'only audit entries after this one', '0')
    .option('--max-age <hours>', 'call the copy stale when it was synced longer ago than this', '24')
    .action((opts: { since: string; maxAge: string }) =>
      run(async () => {
        const since = Number(opts.since);
        const hours = Number(opts.maxAge);
        if (!/^\d+$/.test(opts.since) || !Number.isSafeInteger(since)) throw new Error('--since takes an entry number (seq).');
        if (!Number.isFinite(hours) || hours <= 0) throw new Error('--max-age takes a number of hours.');
        const records = cloudRecords({ dir: io.dir, since, maxAgeMs: hours * 3_600_000 });
        io.out(JSON.stringify(records, null, 2));
        if (records.status !== 'current') process.exitCode = 2;
      })(),
    );
  cloud
    .command('rotate <what>')
    .description('rotate vault-key | fly-token: a new key or workspaces-app token, the old one removed (human-only)')
    .action((what: string) =>
      run(async () => {
        humanOnly('rotate');
        if (what === 'fly-token') return cloudRotateFlyToken(deps());
        if (what !== 'vault-key') throw new Error('Rotate vault-key or fly-token.');
        await cloudRotateVaultKey(deps());
      })(),
    );
  cloud
    .command('destroy')
    .description('Forget the cloud host on the relay and delete its Fly app (human-only, typed confirmation)')
    .action(
      run(async () => {
        humanOnly('destroy');
        const d = deps({ teardown: true });
        const answer = await ask('Type the stack name to destroy it: ');
        await cloudDestroy(d, answer);
      }),
    );
}
