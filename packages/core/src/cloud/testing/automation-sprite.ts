/**
 * The cloud side of one command firing, in one process: the real Sprites pool
 * and watcher over the fake Sprites API, whose automation machine runs the
 * machine's own code on this computer. Tests only.
 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { vi } from 'vitest';
import { OSASCRIPT_STAND_IN, RESULT_MARKER, type SandboxRequest } from '../automation/sandbox.js';
import { POLL_SCRIPT, DONE, RUNNING, START_SCRIPT, STARTED } from '../host/automation-exec.js';
import type { ResponderSeams } from '../host/host-automation-respond.js';
import { HostWorkspaces } from '../host/host-workspaces.js';
import { workspacePolicy } from '../sprites/egress.js';
import { ensureAutomationTemplate, ensureTemplate, mintAutomationToken, mintStackTokens } from '../sprites/provision.js';
import { parseSpritesEnv, startSpritesPool } from '../sprites/serve-sprites.js';
import { SpritesHttp } from '../sprites/sprites-http.js';
import { makePin, type VendorNet } from '../workspace/automation-keys.js';
import { automationMain, type SandboxMachine } from '../workspace/automation-run.js';
import { until, type CloudStack } from './cloud-stack.js';
import { startFakeSprites } from './fake-sprites-http.js';

export const SPRITE_STACK = 'sbsp';

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((r) => server.close(r));
  return port;
}

export async function startSpriteCloud(
  stack: CloudStack,
  input: {
    /** A folder of the test's own. */
    temp: string;
    vendors: { supabase: string; vercel: string };
    /** Stands in for the responder's model and the vendors of its actions. */
    responder?: ResponderSeams;
  },
) {
  const { temp } = input;
  const closers: (() => unknown)[] = [];
  /** Where a script reaches a vendor, on the machine. */
  const vendorPort = await freePort();

  // The fake platform, with the templates and tokens `deploy` makes.
  const sprites = await startFakeSprites();
  closers.push(() => sprites.close());
  const admin = new SpritesHttp(sprites.fake.orgToken(), sprites.url);
  const workspaces = await ensureTemplate(admin, { stack: SPRITE_STACK, release: '1', policy: workspacePolicy() });
  const template = await ensureAutomationTemplate(admin, { stack: SPRITE_STACK, release: '1', vercelVersion: '59.10.0', policy: workspacePolicy() });
  const automation = await mintAutomationToken(admin, SPRITE_STACK);
  const tokens = await mintStackTokens(admin, { stack: SPRITE_STACK, release: '1', maxSprites: 10, projectTemplates: [template.name] });

  // The automation's machine: the machine's own code, with this computer's folders for its own.
  const vendorNet: VendorNet = { pinDir: join(temp, 'pin'), listenHost: '127.0.0.1', tlsPort: vendorPort, hosts: null, platformCa: { bundle: join(temp, 'none'), extra: join(temp, 'none') }, mounts: `tmpfs ${temp} tmpfs rw 0 0` };
  const work = join(temp, 'work');
  const bin = join(temp, 'bin');
  mkdirSync(bin);
  writeFileSync(join(bin, 'osascript'), OSASCRIPT_STAND_IN, { mode: 0o755 });
  /** The Mac's script folder: paths are the same on both sides. */
  const mac = { folder: '' };
  const standIn: SandboxMachine = {
    work,
    notifications: join(work, 'notifications'),
    user: { uid: process.getuid!(), gid: process.getgid!() },
    prefix: '',
    path: `${bin}:${process.env.PATH}`,
    prepare: () => {
      // The machine's home starts empty. Here it is the folder the Mac, now quit, left.
      rmSync(mac.folder, { recursive: true, force: true });
      rmSync(work, { recursive: true, force: true });
      mkdirSync(join(work, 'store'), { recursive: true });
      writeFileSync(standIn.notifications, '');
    },
    endUserProcesses: () => {},
    checkHome: () => {},
  };

  let routerPort = 0;
  /** Everything that reached the machine or left it. */
  const atMachine: string[] = [];
  const printed = new Map<string, string>();
  const write = process.stdout.write.bind(process.stdout);
  let current = '';
  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: string | Uint8Array, ...rest: never[]) => {
    if (typeof chunk !== 'string' || !chunk.includes(RESULT_MARKER)) return write(chunk, ...rest);
    printed.set(current, chunk);
    return true;
  }) as typeof process.stdout.write);
  sprites.fake.onExec((sprite, argv) => {
    atMachine.push(argv.join(' '));
    const answer = (stdout: string) => ({ exitCode: 0, stdout, stderr: '' });
    if (argv.includes('--pin')) return answer(`${makePin(sprite.name, vendorNet)}\n`);
    if (argv[2] === START_SCRIPT) {
      const sent = sprite.tmpfs.get(argv[4]!)!;
      atMachine.push(sent);
      const request = JSON.parse(sent) as SandboxRequest;
      // On a Sprite the link's name reaches the host through the stack's grant; here it is this port.
      if (request.link) Object.assign(request.link, { host: '127.0.0.1', port: routerPort });
      const file = join(temp, 'request.json');
      writeFileSync(file, JSON.stringify(request));
      current = argv[4]!.replace(/^.*\//, '').replace(/\.json$/, '');
      void automationMain([file], undefined, standIn, vendorNet);
      return answer(`${STARTED}\n`);
    }
    if (argv[2] === POLL_SCRIPT) {
      const output = printed.get(argv[4]!);
      if (output === undefined) return answer(`${RUNNING}\n`);
      atMachine.push(output);
      return answer(`${output}\n${DONE} 0\n`);
    }
    return null;
  });

  const env = JSON.stringify({ stack: SPRITE_STACK, release: '1', templateCheckpoint: workspaces.checkpoint, automations: { template: template.name, checkpoint: template.checkpoint, maxMonthlyCents: 2000 } });
  const { watcher } = startSpritesPool(
    stack.host,
    new HostWorkspaces(stack.host),
    parseSpritesEnv(env)!,
    { host: tokens.host.token, fork: tokens.fork.token, usage: tokens.usage.token, automation: automation.token },
    (line) => void (routerPort = Number(/workspace link on :(\d+)/.exec(line)?.[1] ?? routerPort)),
    {
      api: (token) => new SpritesHttp(token, sprites.url),
      routerPort: 0,
      routerHost: '127.0.0.1',
      automations: { vendors: input.vendors, checkHome: () => {}, pollMs: 20, ...(input.responder ? { responder: input.responder } : {}) },
    },
  );
  closers.push(() => watcher.close());
  await until(() => routerPort > 0, 5000, 'the router');

  return {
    vendorPort,
    sprites,
    work,
    mac,
    atMachine,
    async close() {
      for (const close of closers.splice(0).reverse()) await close();
    },
  };
}
