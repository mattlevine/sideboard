/**
 * Prompt automations' workspaces on the fake Sprites platform, in one process:
 * the real Sprites pool as `serve` starts it, and for every boot a real
 * workspace host, root's run-folder work and the run's own egress proxy. Only
 * the agent is a stand-in, and this computer's folders stand for the Sprite's
 * disk (testing/run-folder-rig.ts). Tests only.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CloudHost } from '../host/cloud-host.js';
import { HostWorkspaces } from '../host/host-workspaces.js';
import { BOOT_KEY_PATH, REKEY_COMMAND, SPRITE_BOOT_DIR } from '../sprites/boot-key.js';
import { workspacePolicy } from '../sprites/egress.js';
import { ensureAutomationTemplate, ensureTemplate, mintAutomationToken, mintStackTokens } from '../sprites/provision.js';
import { parseSpritesEnv, startSpritesPool } from '../sprites/serve-sprites.js';
import { SpritesHttp } from '../sprites/sprites-http.js';
import { connectionsCarry } from '../workspace/connection-intercept.js';
import { constrainedTls } from '../workspace/github-ca.js';
import { directRunFolder, type RunFolderOps } from '../workspace/run-folder.js';
import { macHome } from '../automation/mac-grant.js';
import { startSniProxy, type SniProxy } from '../workspace/sni-proxy.js';
import type { WorkspaceBoot } from '../workspace/wire.js';
import { DirectSpawner, WorkspaceHost, type AgentSpawner } from '../workspace/workspace-host.js';
import { until } from './cloud-stack.js';
import { startFakeSprites } from './fake-sprites-http.js';
import type { FakeSprite } from './fake-sprites.js';
import { RIG_HOME, rigSys } from './run-folder-rig.js';
import { bootCredentials, rekeyHandler } from './sprites-guest.js';
import { standInSpawner, type Stand } from './stand-in-claude.js';

const STACK = 'sbsp';

/**
 * On a Sprite the vendors' names resolve to the egress proxy and its CA is
 * trusted. Here Python is told both as it starts.
 */
const TO_THE_GATE = `import os, socket, ssl
_port = int(os.environ['MADE_UP_GATE'])
_real = socket.getaddrinfo
def _lookup(name, port, *args, **kwargs):
    if name == 'api.supabase.com':
        return _real('127.0.0.1', _port, *args, **kwargs)
    return _real(name, port, *args, **kwargs)
socket.getaddrinfo = _lookup
_context = ssl.create_default_context(cafile=os.environ['MADE_UP_CA'])
ssl._create_default_https_context = lambda *args, **kwargs: _context
`;

/**
 * A run lays only the home of a Mac (`/Users/<name>`), and a test Mac's home is
 * a temporary folder. Root's helper is told the one and answers with the other.
 */
function asAMacHome(ops: RunFolderOps): RunFolderOps {
  const home = macHome();
  const swap = <T>(value: T, from: string, to: string): T => JSON.parse(JSON.stringify(value).replaceAll(from, to)) as T;
  return { run: async (job, signal) => swap(await ops.run(swap(job, home, RIG_HOME), signal), RIG_HOME, home) };
}

export async function startPromptSprites(
  host: CloudHost,
  input: {
    /** A folder of the test's own: each Sprite's disk is under it. */
    temp: string;
    vendors: { supabase: string; vercel: string };
  },
) {
  const closers: (() => unknown)[] = [];
  const sprites = await startFakeSprites();
  closers.push(() => sprites.close());
  const admin = new SpritesHttp(sprites.fake.orgToken(), sprites.url);
  const workspaces = await ensureTemplate(admin, { stack: STACK, release: '1', policy: workspacePolicy() });
  const template = await ensureAutomationTemplate(admin, { stack: STACK, release: '1', vercelVersion: '59.10.0', policy: workspacePolicy() });
  const automation = await mintAutomationToken(admin, STACK);
  const tokens = await mintStackTokens(admin, { stack: STACK, release: '1', maxSprites: 10, projectTemplates: [template.name] });

  const agents = standInSpawner();
  const direct = new DirectSpawner();
  const spawner: AgentSpawner = {
    spawn: (spec) => (spec.argv.includes('--mcp-config') ? agents.spawner.spawn(spec) : direct.spawn(spec)),
    killAll: () => direct.killAll(),
  };
  const gateDir = join(input.temp, 'gate');
  mkdirSync(gateDir, { recursive: true });
  writeFileSync(join(gateDir, 'sitecustomize.py'), TO_THE_GATE);

  let routerPort = 0;
  const running = new Map<string, { stop: () => Promise<void> }>();
  /** One disk per Sprite, whatever boots on it. */
  const disks = new Map<string, ReturnType<typeof rigSys>>();
  /** Every boot: which machine, and what it was told it is. */
  const boots: { sprite: string; boot: WorkspaceBoot }[] = [];
  /** What each run's egress proxy allowed and refused. */
  const egress: string[] = [];
  /** A machine that did not come up: a test that waits in vain says why. */
  const failed: unknown[] = [];

  async function start(sprite: FakeSprite): Promise<void> {
    await running.get(sprite.name)?.stop();
    const boot = JSON.parse(sprite.disk.get(`${SPRITE_BOOT_DIR}/workspace.json`)!) as WorkspaceBoot;
    const pin = sprite.disk.get(`${SPRITE_BOOT_DIR}/host.pub`)!.trim();
    const { secretKey, token } = bootCredentials(sprite);
    boots.push({ sprite: sprite.name, boot });
    const target = { host: '127.0.0.1', port: routerPort, pin, clientSecretKey: secretKey };
    const volume = join(input.temp, 'disks', sprite.name);
    mkdirSync(join(volume, 'home'), { recursive: true });

    const closing: (() => Promise<unknown>)[] = [];
    let gate: SniProxy | null = null;
    const carry = connectionsCarry(boot, join(volume, 'connections'));
    const ca = join(volume, 'gate-ca.pem');
    if (carry && boot.promptAutomation?.sealed) {
      writeFileSync(ca, carry.tls.ca);
      gate = await startSniProxy({
        listenHost: '127.0.0.1',
        tlsPort: 0,
        httpPort: 0,
        resolve: async () => [],
        router: target,
        machineToken: token,
        connections: carry,
        sealed: { hosts: boot.promptAutomation.hosts ?? [], models: [], tls: constrainedTls('Made-up model proxy', ['invalid']), signIns: () => new Set() },
        onDecision: (d) => egress.push(`${d.allowed ? 'allow' : 'refuse'} ${d.host} ${d.reason}`),
      });
      closing.push(() => gate!.close());
    }
    const sys = disks.get(sprite.name) ?? rigSys(volume);
    disks.set(sprite.name, sys);
    const workspace = new WorkspaceHost({
      boot,
      target,
      machineToken: token,
      storeDir: join(volume, 'store'),
      checkoutDir: join(volume, 'checkout'),
      credsDir: join(volume, 'creds'),
      signInsFile: join(volume, 'sign-ins'),
      spawner,
      taintMarker: 'present',
      release: 'test',
      baseEnv: { PATH: process.env.PATH ?? '', HOME: join(volume, 'home') },
      idleReportMs: 100,
      runFolder: asAMacHome(
        directRunFolder({
          ...sys,
          commandPrefix: (trace) => `${sys.commandPrefix(trace)}/usr/bin/env PYTHONPATH=${gateDir} MADE_UP_GATE=${gate?.tlsPort ?? 0} MADE_UP_CA=${ca} `,
        }),
      ),
      writeLease: () => {},
    });
    workspace.start();
    closing.unshift(() => workspace.stop());
    const unwatch = sprites.fake.watch(sprite.name, (now) => {
      if (now.status !== 'running') void running.get(sprite.name)?.stop();
    });
    running.set(sprite.name, {
      stop: async () => {
        running.delete(sprite.name);
        unwatch();
        for (const close of closing) await close().catch(() => {});
        // A restart drops the bind mounts, which here are links.
        for (const mounted of sys.mounts()) sys.unmount(mounted);
      },
    });
  }

  const rekey = rekeyHandler();
  sprites.fake.onExec((sprite, argv, user) => {
    if (argv.join(' ') !== REKEY_COMMAND.join(' ')) return null;
    const answer = rekey(sprite, argv, user);
    // The host pins this boot's key when the exec answers; the machine dials until it has.
    if (sprite.tmpfs.has(BOOT_KEY_PATH)) void start(sprite).catch((err: unknown) => failed.push(err));
    return answer;
  });

  const env = JSON.stringify({ stack: STACK, release: '1', templateCheckpoint: workspaces.checkpoint, automations: { template: template.name, checkpoint: template.checkpoint, maxMonthlyCents: 2000 } });
  const hostWorkspaces = new HostWorkspaces(host);
  const { pool, watcher } = startSpritesPool(
    host,
    hostWorkspaces,
    parseSpritesEnv(env)!,
    { host: tokens.host.token, fork: tokens.fork.token, usage: tokens.usage.token, automation: automation.token },
    (line) => void (routerPort = Number(/workspace link on :(\d+)/.exec(line)?.[1] ?? routerPort)),
    {
      api: (token) => new SpritesHttp(token, sprites.url),
      routerPort: 0,
      routerHost: '127.0.0.1',
      automations: { vendors: input.vendors, checkHome: () => {}, pollMs: 20 },
    },
  );
  await until(() => routerPort > 0, 5000, 'the router');

  return {
    sprites,
    pool,
    /** Every agent started, in order. */
    agents: agents.started as Stand[],
    boots,
    egress,
    failed,
    async close() {
      for (const machine of [...running.values()]) await machine.stop();
      watcher.close();
      pool.close();
      hostWorkspaces.close();
      await host.router.close();
      for (const close of closers.splice(0).reverse()) await close();
    },
  };
}
