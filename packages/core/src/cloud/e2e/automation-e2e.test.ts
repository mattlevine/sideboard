import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SANDBOX } from '../automation/sandbox.js';
import { AUTOMATIONS_FEATURE, type AutomationBundle, type AutomationFile, type AutomationRunResult } from '../automation/types.js';
import { START_SCRIPT } from '../host/automation-exec.js';
import { lockNow } from '../host/host-effects.js';
import { AutomationRunRefused, startAutomations, type AutomationSandboxes } from '../host/host-automation-run.js';
import { openCards } from '../host/host-journal-ops.js';
import { shippedHostFeatures } from '../host/host-options.js';
import { automationTemplateScript, MODEL_CLIS } from '../sprites/automation-template.js';
import { workspacePolicy } from '../sprites/egress.js';
import { automationLabel, automationSpriteName, workspaceSpriteName } from '../sprites/naming.js';
import { ensureAutomationTemplate, ensureTemplate, mintAutomationToken, mintStackTokens } from '../sprites/provision.js';
import type { SpritesApi } from '../sprites/sprites-api.js';
import { SpritesHttp } from '../sprites/sprites-http.js';
import { startCloudStack, until, type CloudStack } from '../testing/cloud-stack.js';
import { startFakeSprites, type FakeSpritesServer } from '../testing/fake-sprites-http.js';
import { approveAsOwner } from '../testing/flows.js';

/**
 * A cloud automation in a real Linux machine (docs/system/cloud-automations-sandbox.md):
 * the template built by the script `deploy` runs, the real host runner, and a
 * container for the automation's Sprite, with a stand-in watch script.
 *
 *   CLOUD_SEC_E2E=1 CLOUD_SEC_WS_IMAGE=sideboard-workspace:dev \
 *     pnpm --filter @sideboard-ai/core exec vitest run src/cloud/e2e/automation-e2e.test.ts
 *
 * The bundle is the workspace image's `/app`. What Docker cannot show (the
 * Sprite's platform services and control socket, a cold stop, the real image
 * and usage) is listed in that doc.
 */

const RUN = process.env.CLOUD_SEC_E2E === '1';
const IMAGE = process.env.CLOUD_SEC_WS_IMAGE || 'sideboard-workspace:dev';
const MIRROR = process.env.DOCKER_BUILD_MIRROR || 'public.ecr.aws/docker/library';
const BASE = `${MIRROR}/node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e`;
const STACK = 'sbsp';
const VERCEL = '59.10.0';
const TAG = `sbauto-${randomBytes(4).toString('hex')}`;
const TEMPLATE_IMAGE = `${TAG}:template`;
const HOME = '/Users/sam';
const MADE = Date.UTC(2026, 0, 2, 3, 4, 5);

/** Async on purpose: the cloud host is in this process and must keep serving, and Lock must reach a run. */
function docker(args: string[], input?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile('docker', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 600_000 }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout, stderr }));
    child.stdin?.end(input ?? '');
  });
}

async function must(args: string[], input?: string): Promise<string> {
  const r = await docker(args, input);
  if (r.code !== 0) throw new Error(`docker ${args.slice(0, 3).join(' ')}: ${(r.stderr || r.stdout).slice(-800)}`);
  return r.stdout.trim();
}

/** The template image: the node base, then exactly what `deploy` runs on the template Sprite. */
async function buildTemplate(dir: string): Promise<void> {
  const packer = `${TAG}-pack`;
  const bundle = join(dir, 'bundle.tgz');
  await must(['run', '--name', packer, '--entrypoint', 'tar', IMAGE, '-czf', '/tmp/bundle.tgz', '-C', '/app', '.']);
  await must(['cp', `${packer}:/tmp/bundle.tgz`, bundle]);
  await must(['rm', '-f', packer]);
  const builder = `${TAG}-build`;
  await must(['run', '-d', '--name', builder, BASE, 'sleep', 'infinity']);
  await must(['cp', bundle, `${builder}:/tmp/bundle.tgz`]);
  const sha256 = createHash('sha256').update(readFileSync(bundle)).digest('hex');
  const out = await must(['exec', '-i', builder, 'sh', '-c', 'cat > /root/setup.sh && sh /root/setup.sh'], automationTemplateScript({ path: '/tmp/bundle.tgz', sha256 }, { vercelVersion: VERCEL }));
  expect(out).toContain('automation-template-ready');
  // What a platform image could leave on disk for anyone to write to.
  await must(['exec', builder, 'sh', '-c', 'mkdir -m 1777 /var/spool/shared && touch /var/spool/shared/notes && chmod 666 /var/spool/shared/notes']);
  await must(['commit', builder, TEMPLATE_IMAGE]);
  await must(['rm', '-f', builder]);
}

const containers = new Set<string>();
const running = async (name: string) => (await docker(['inspect', '-f', '{{.State.Running}}', name])).stdout.trim() === 'true';

/** The automation's Sprite as a container: the disk survives a stop, mounts and processes do not. */
async function machine(sprite: string): Promise<string> {
  const name = `${TAG}-${sprite.slice(-12)}`;
  if (await running(name)) return name;
  if (containers.has(name)) await must(['start', name]);
  else {
    await must(['run', '-d', '--init', '--name', name, '--cap-add', 'SYS_ADMIN', '--cap-add', 'NET_ADMIN', '--security-opt', 'apparmor=unconfined', TEMPLATE_IMAGE, 'sleep', 'infinity']);
    containers.add(name);
  }
  // Stands in for a platform listener: root's, on every address, up before any run.
  await must(['exec', '-d', name, 'python3', '-m', 'http.server', '8000', '--bind', '::']);
  await must(['exec', name, 'sh', '-c', 'for i in $(seq 50); do ss -Hltn | grep -q ":8000 " && exit 0; sleep 0.1; done; exit 1']);
  return name;
}

/** The Sprites client, with exec and stop carried out on the containers. */
function onDocker(api: SpritesApi): SpritesApi {
  const files = new Map<string, string>();
  const of = (sprite: string) => `${TAG}-${sprite.slice(-12)}`;
  const over: Partial<SpritesApi> = {
    writeFile: async (name, path, data, mode) => {
      files.set(`${name}:${path}`, String(data));
      return api.writeFile(name, path, data, mode);
    },
    exec: async (name, argv) => {
      const container = await machine(name);
      // The files API's write, carried into the container as the run starts.
      if (argv[2] === START_SCRIPT) await must(['exec', '-i', container, 'sh', '-c', 'umask 077; cat > "$0"', argv[4]!], files.get(`${name}:${argv[4]}`)!);
      const r = await docker(['exec', '-u', '0', container, ...argv]);
      return { exitCode: r.code, stdout: r.stdout, stderr: r.stderr };
    },
    stopSprite: async (name, opts) => {
      if (containers.has(of(name))) await must(['stop', '-t', '0', of(name)]);
      return api.stopSprite(name, opts);
    },
  };
  return new Proxy(api, {
    get(target, prop, recv) {
      const own = over[prop as keyof SpritesApi];
      if (own) return own;
      const v = Reflect.get(target, prop, recv) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

/** A watch over a made-up disk: it remembers what it has seen, and looks around the machine it is in. */
const WATCH = `#!/usr/bin/env python3
import json, os, shutil, socket, subprocess, time
mode = os.environ.get("MODE", "")
state = os.path.expanduser("~/watch/state/seen.json")
def refused(act):
    try:
        act()
        return False
    except OSError:
        return True
def reaches(host, port=8000):
    try:
        socket.create_connection((host, port), 2).close()
        return True
    except OSError:
        return False
def own_server():
    server = socket.socket()
    server.bind(("127.0.0.1", 0))
    server.listen()
    return reaches("127.0.0.1", server.getsockname()[1])
def writable_on_disk():
    found = subprocess.run(["find", "/", "-xdev", "-writable", "!", "-type", "l"], capture_output=True, text=True).stdout.split()
    return [p for p in found if not os.path.ismount(p)]
LEFT = [os.path.expanduser("~/watch/left"), "/tmp/left", "/var/tmp/left", "/run/lock/left", "/dev/shm/left"]
def alive(pid):
    try:
        return "State:\\tZ" not in open("/proc/%s/status" % pid).read()
    except OSError:
        return False
if mode == "sleep":
    time.sleep(120)
if mode == "crash":
    if not os.path.exists("/tmp/pid"):
        child = subprocess.Popen(["sleep", "300"], start_new_session=True)
        open("/tmp/pid", "w").write(str(child.pid))
    else:
        print("left running: %s" % alive(open("/tmp/pid").read()))
    print("seen %d" % len(json.load(open(state))))
    json.dump(["lost"], open(state, "w"))
    raise SystemExit(1)
seen = json.load(open(state))
if mode == "look":
    print(json.dumps({
        "script": os.path.abspath(__file__), "cwd": os.getcwd(), "home": os.path.expanduser("~"), "uid": os.getuid(),
        "scriptMtime": os.stat(__file__).st_mtime, "stateMtime": os.stat(state).st_mtime,
        "writeRefused": refused(lambda: open(__file__, "w")), "renameRefused": refused(lambda: os.rename(__file__, __file__ + ".old")),
        "left": [p for p in LEFT if os.path.exists(p)],
        "writableOnDisk": writable_on_disk(),
        "models": [t for t in ${JSON.stringify(MODEL_CLIS)} if shutil.which(t)],
        "signIns": [p for p in ["~/.claude", "~/.claude.json", "~/.codex", "~/.config/gh", "~/.gitconfig"] if os.path.exists(os.path.expanduser(p))],
        "env": sorted(os.environ),
        "vercel": subprocess.run(["vercel", "--version"], capture_output=True, text=True).stdout.strip().split("\\n")[-1],
        "platform": [h for h in [socket.gethostbyname(socket.gethostname()), "127.0.0.1", "127.0.0.2", "::1", "::ffff:127.0.0.1", "0.0.0.0"] if reaches(h)],
        "ownServer": own_server(),
    }))
    for p in LEFT:
        open(p, "w").write("x")
json.dump(seen + ["item"], open(state, "w"))
if mode == "alert":
    subprocess.run(["/usr/bin/osascript", "-e", 'display notification "disk almost full"'], check=True)
if mode != "look":
    print("OK")
`;

const file = (path: string, role: AutomationFile['role'], text: string): AutomationFile => ({ path, role, mtimeMs: MADE, bytes: Buffer.from(text).toString('base64url') });
const text = (f: AutomationFile) => Buffer.from(f.bytes, 'base64url').toString('utf8');

function bundle(mode = '', id = 'a1'): AutomationBundle {
  const script = `${HOME}/watch/check.py`;
  const seen = `${HOME}/watch/state/seen.json`;
  const cursor = `${HOME}/watch/state/cursor`;
  return {
    version: 'v1',
    grant: { id, name: 'Disk watch', when: { kind: 'every', every: '30m' }, chatId: 'c1', command: script, cwd: `${HOME}/watch`, home: HOME, variables: { MODE: mode }, keyNames: [], timeoutMinutes: 3, sourceFiles: [script], stateFiles: [seen, cursor], limits: { maxRequestsPerRun: 10 }, safeToRunTwice: true },
    files: [file(script, 'source', WATCH), file(seen, 'state', '["first"]'), file(cursor, 'state', '7')],
  };
}

describe.skipIf(!RUN)('a cloud automation in a Linux machine', () => {
  let dir: string;
  let stack: CloudStack;
  let server: FakeSpritesServer;
  let runner: AutomationSandboxes;
  const name = automationSpriteName(STACK, 'a1');

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'sbauto-'));
    await buildTemplate(dir);
    stack = await startCloudStack();
    await approveAsOwner(stack);
    await until(() => stack.host.hostState === 'serving', 5000, 'host serving');
    // The gate, as the slice that turns automations on leaves it.
    Object.assign(stack.host, { features: { ...shippedHostFeatures(), [AUTOMATIONS_FEATURE]: true } });
    server = await startFakeSprites();
    const admin = new SpritesHttp(server.fake.orgToken(), server.url);
    await ensureTemplate(admin, { stack: STACK, release: '1', policy: workspacePolicy() });
    const template = await ensureAutomationTemplate(admin, { stack: STACK, release: '1', vercelVersion: VERCEL, policy: workspacePolicy() });
    const automation = await mintAutomationToken(admin, STACK);
    const tokens = await mintStackTokens(admin, { stack: STACK, release: '1', maxSprites: 10, projectTemplates: [template.name] });
    runner = startAutomations(stack.host, {
      stack: STACK,
      template: template.name,
      checkpoint: template.checkpoint,
      maxMonthlyCents: 2000,
      api: onDocker(new SpritesHttp(automation.token, server.url)),
      fork: new SpritesHttp(tokens.fork.token, server.url),
      usage: new SpritesHttp(tokens.usage.token, server.url),
      now: () => server.fake.now(),
      tickMs: 3_600_000,
      pollMs: 500,
    })!;
  }, 600_000);

  afterAll(async () => {
    runner?.close();
    await server?.close();
    await stack?.close();
    for (const c of [...containers, `${TAG}-pack`, `${TAG}-build`]) await docker(['rm', '-f', c]);
    await docker(['rmi', '-f', TEMPLATE_IMAGE]);
    if (dir) rmSync(dir, { recursive: true, force: true });
  }, 120_000);

  const run = (mode: string, id?: string): Promise<AutomationRunResult> => runner.run(bundle(mode, id), {});
  const look = async () => {
    const result = await run('look');
    expect(result.attempts.map((a) => a.status)).toEqual(['exit0']);
    return { result, saw: JSON.parse(result.attempts[0]!.output) as Record<string, unknown> };
  };
  const stopped = async () => {
    expect(server.fake.get(name).status).toBe('cold');
    for (const c of containers) expect(await running(c)).toBe(false);
  };

  it('has the Mac’s paths and times, a script it cannot write, nothing writable on disk, no model, sign-in or platform listener, and stops', async () => {
    const { result, saw } = await look();
    expect(saw).toMatchObject({
      script: `${HOME}/watch/check.py`,
      cwd: `${HOME}/watch`,
      home: HOME,
      uid: SANDBOX.uid,
      scriptMtime: MADE / 1000,
      stateMtime: MADE / 1000,
      writeRefused: true,
      renameRefused: true,
      left: [],
      writableOnDisk: [],
      models: [],
      signIns: [],
      vercel: VERCEL,
      platform: [],
      ownServer: true,
    });
    expect((saw.env as string[]).filter((n) => /ANTHROPIC|OPENAI|CLAUDE|CODEX|GH_|GITHUB|SIDEBOARD_CLOUD|MCP/.test(n))).toEqual([]);
    expect(server.fake.get(name).labels).toEqual([automationLabel(STACK)]);
    expect(result).toMatchObject({ counted: true, quiet: false });
    // The state comes back: the file it wrote with a new time, the one it left alone with its own.
    expect(JSON.parse(text(result.state![0]!))).toEqual(['first', 'item']);
    expect(result.state![0]!.mtimeMs).toBeGreaterThan(MADE);
    expect(result.state![1]).toEqual(bundle().files[2]);
    await stopped();
    // Nothing of that run is in the next one.
    expect((await look()).saw.left).toEqual([]);
  }, 120_000);

  it('is quiet on one OK line, and a recorded notification alerts', async () => {
    expect(await run('')).toMatchObject({ quiet: true, counted: true, notifications: [] });
    expect(await run('alert')).toMatchObject({ quiet: false, counted: true, notifications: ['-e display notification "disk almost full"'] });
    await stopped();
  }, 120_000);

  it('ends what a failed attempt left running, puts the state back and keeps none', async () => {
    const result = await run('crash');
    expect(result).toMatchObject({ counted: false, state: null });
    expect(result.attempts.map((a) => a.output.trim().split('\n'))).toEqual([['seen 1'], ['left running: False', 'seen 1']]);
    await stopped();
  }, 120_000);

  it('either budget running out leaves the other side running', async () => {
    const fake = server.fake;
    const workspace = workspaceSpriteName(STACK, '/repo/a', 'op1');
    fake.create(fake.auth(fake.orgToken()), { name: workspace });
    const spend = (sprite: string, dollars: number) => fake.usage.set(sprite, { cpuSec: (dollars / 0.0385) * 3600, memoryByteSec: 0, writes: 0, at: fake.now() });
    // The workspaces are far over theirs: an automation still runs.
    spend(workspace, 500);
    expect(await run('')).toMatchObject({ counted: true });
    spend(name, 21);
    await expect(run('')).rejects.toMatchObject({ code: 'budget' });
    expect(fake.get(workspace).status).toBe('running');
    expect(Object.values(openCards(stack.host)).map((c) => c.fields.title)).toEqual(['Cloud automations reached their $20.00 monthly budget and stopped']);
    fake.usage.delete(name);
  }, 120_000);

  it('Lock stops a run that is going, and starts no other', async () => {
    const going = run('sleep', 'a2').then(
      () => 'ran',
      (err: unknown) => (err instanceof AutomationRunRefused ? err.code : String(err)),
    );
    const sprite = automationSpriteName(STACK, 'a2');
    const container = () => [...containers].find((c) => c.endsWith(sprite.slice(-12)));
    const started = Date.now();
    for (;;) {
      const c = container();
      if (c && (await docker(['exec', c, 'pgrep', '-u', String(SANDBOX.uid), '-f', 'check.py'])).code === 0) break;
      if (Date.now() - started > 60_000) throw new Error('the script never started');
      await new Promise((r) => setTimeout(r, 200));
    }
    lockNow(stack.host);
    expect(await going).toBe('locked');
    expect(await running(container()!)).toBe(false);
    await expect(run('')).rejects.toMatchObject({ code: 'locked' });
  }, 120_000);
});
