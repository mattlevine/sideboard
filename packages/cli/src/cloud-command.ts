import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { constants } from 'node:os';
import { createInterface } from 'node:readline';
import type { Command } from 'commander';
import {
  cloudAdoptMachine,
  cloudDeploy,
  cloudDestroy,
  cloudRecover,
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
 * Sprites (§21.3, §21.24): the workspace bundle comes from SIDEBOARD_SPRITES_BUNDLE
 * and the host's from SIDEBOARD_SPRITES_HOST_BUNDLE (`pnpm deploy --prod` of
 * apps/workspace and apps/cloud-host, as .tgz) until the release workflow
 * publishes them. The host is a Sprite; it has no route to expose.
 */
function bundleAt(env: string): Buffer {
  const path = process.env[env]?.trim();
  if (!path) throw new Error(`Set ${env} to the bundle (.tgz) for this release.`);
  return readFileSync(path);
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
  hostBundle(): Buffer;
  workspaceBundle(): Buffer;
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

export function defaultCloudCliIo(): CloudCliIo {
  return {
    dir: macCloudDir(),
    flyToken: defaultFlyToken,
    relay: () => {
      const integrations = loadAppSettings().integrations;
      const relayUrl = remoteRelayUrl(integrations.remoteRelayUrl);
      return { origin: remoteAccountHttpOrigin(relayUrl), relayUrl, accountToken: integrations.remoteAccountToken?.trim() ?? '' };
    },
    hostBundle: () => bundleAt('SIDEBOARD_SPRITES_HOST_BUNDLE'),
    workspaceBundle: () => bundleAt('SIDEBOARD_SPRITES_BUNDLE'),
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
    bundle: async () => io.workspaceBundle(),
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
        hostBundle: async () => io.hostBundle(),
      })
    : null;
  if (host) openHosts.push(host);
  return {
    fly: host ?? (io.fly ? io.fly(io.flyToken()) : new FlyHttp(io.flyToken())),
    relay: io.relay(),
    resolveImage: host ? async () => hostBundleImage(io.hostBundle()) : (release) => resolveCloudHostImage(release),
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
