import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
  cloudWorkspacesStatus,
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
  type CloudCliDeps,
  type StackConfigReadOptions,
} from '@sideboard-ai/core';
import { CLI_VERSION } from './version.js';

/**
 * `sideboard cloud` (docs/system/self-hosted-cloud.md §9.1): the self-hosted
 * cloud host on Fly. The stack uses this Mac's relay and its signed-in account
 * (Settings → Remote). Fly calls use the person's own token: FLY_API_TOKEN, or
 * `fly auth token`. `deploy`, `rotate` and `destroy` are human-only: they run
 * only from a terminal, never from an agent or a tool.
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
};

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
  const run = (fn: () => Promise<unknown>): (() => Promise<void>) => async () => {
    try {
      await fn();
    } catch (err) {
      io.err(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    } finally {
      for (const h of openHosts.splice(0)) await h.close().catch((err: unknown) => io.err(`Revoking the host Sprite's access token failed (${err instanceof Error ? err.message : String(err)}); status flags it.`));
    }
  };
  const cloud = program.command('cloud').description('Your self-hosted cloud host on Fly (preview)');
  cloud
    .command('init')
    .description('Write ~/.sideboard/cloud/stack.toml and print the plan and estimate')
    .requiredOption('--name <name>', 'stack name: <name>-host on network <name>-cloud')
    .requiredOption('--org <slug>', 'Fly org (a dedicated org for the stack is recommended)')
    .option('--region <region>', 'Fly region', 'sjc')
    .option('--sprites-org <slug>', 'Sprites org slug for cloud workspaces (shown in the Sprites dashboard)')
    .option('--release <version>', 'Sideboard release for the cloud host image')
    .action((opts: { name: string; org: string; region: string; spritesOrg?: string; release?: string }) =>
      run(() => cloudInit(deps(), { name: opts.name, org: opts.org, region: opts.region, release: opts.release ?? CLI_VERSION, ...(opts.spritesOrg ? { spritesOrg: opts.spritesOrg } : {}) }))(),
    );
  cloud.command('plan').description('Desired against actual; changes nothing').action(run(() => cloudPlan(deps())));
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
        await cloudDeploy(deps(), { rePair: Boolean(opts.rePair), workspaces: Boolean(opts.workspaces) });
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
        io.out(`${s.app}: ${s.machine ? s.machine.state : 'no machine'} · release ${s.release}`);
        if (s.code) io.out(`Code ${s.code}${s.keyMatches === false ? ' (does NOT match the key this Mac pinned)' : ''}`);
        if (s.relay) io.out(`Relay: ${s.relay.online ? 'online' : 'offline'}, ${s.relay.ownerBound ? 'approved' : 'waiting for approval'}`);
        io.out(`Owner secret: ${s.ownerSecret}`);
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
