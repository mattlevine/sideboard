import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { START_SCRIPT, STARTED, POLL_SCRIPT, RUNNING, DONE } from '../host/automation-exec.js';
import { alertsOf } from '../host/host-automation-alerts.js';
import type { AutomationRunEnded } from '../host/host-automation-results.js';
import { automationStore } from '../host/host-automation-store.js';
import { sourcesDigest } from './grant.js';
import { HostWorkspaces } from '../host/host-workspaces.js';
import { workspacePolicy } from '../sprites/egress.js';
import { automationSpriteName } from '../sprites/naming.js';
import { ensureAutomationTemplate, ensureTemplate, mintAutomationToken, mintStackTokens } from '../sprites/provision.js';
import { parseSpritesEnv, startSpritesPool } from '../sprites/serve-sprites.js';
import { SpritesHttp } from '../sprites/sprites-http.js';
import { fakeVendors } from '../testing/automation-env.js';
import { automationMac } from '../testing/automation-mac.js';
import { startCloudStack, until } from '../testing/cloud-stack.js';
import { startFakeSprites } from '../testing/fake-sprites-http.js';
import { approveAsOwner } from '../testing/flows.js';
import { automationMain, type SandboxMachine } from '../workspace/automation-run.js';
import { makePin, type VendorNet } from '../workspace/automation-keys.js';
import { scheduleGate, setScheduleGate } from '../../orchestrator/schedule-gate.js';
import { macAutomations } from './mac-wiring.js';
import { OSASCRIPT_STAND_IN, RESULT_MARKER, type SandboxRequest } from './sandbox.js';

/**
 * One firing from end to end (F17): a Mac approves an automation and quits; the
 * cloud host claims it, forks a machine, and runs it there; the script's vendor
 * request comes back through the host, which holds the key; the result is kept
 * and its state written back. A real relay, host and router, the fake Sprites
 * API, fake vendors, and the machine's own code on this computer.
 */

const STACK = 'sbsp';
const PROJECT = 'exampleprojectref';

const script = (port: number) => `import http.client, json, os, socket, ssl

class Vendor(http.client.HTTPSConnection):
    def connect(self):
        raw = socket.create_connection(('127.0.0.1', ${port}), 30)
        self.sock = ssl.create_default_context(cafile=os.environ['SSL_CERT_FILE']).wrap_socket(raw, server_hostname=self.host)

vendor = Vendor('api.supabase.com')
vendor.request('POST', '/v1/projects/${PROJECT}/database/query', json.dumps({'query': 'select 1', 'read_only': True}),
               {'authorization': 'Bearer ' + os.environ['SUPABASE_ACCESS_TOKEN'], 'content-type': 'application/json'})
answer = vendor.getresponse()
print('vendor', answer.status, 'key', os.environ['SUPABASE_ACCESS_TOKEN'])
with open('seen.json') as f:
    seen = json.load(f)
seen['seen'].append(answer.status)
with open('seen.json', 'w') as f:
    json.dump(seen, f)
`;

async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((r) => server.close(r));
  return port;
}

const closers: (() => unknown)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  vi.restoreAllMocks();
});

describe('F17: one firing, end to end', { timeout: 120_000 }, () => {
  it('claims while the Mac is away, runs in a machine that never holds the key, and records the result', async () => {
    const vendors = await fakeVendors();
    closers.push(() => vendors.close());
    const temp = mkdtempSync(join(tmpdir(), 'run-path-'));
    closers.push(() => rmSync(temp, { recursive: true, force: true }));
    const vendorPort = await freePort();

    const stack = await startCloudStack();
    closers.push(() => stack.close());
    const clock = { skew: 0 };
    const ended: AutomationRunEnded[] = [];
    await stack.startHost({ now: () => Date.now() + clock.skew, lead: { leadTickMs: 50, onRunEnded: (end) => void ended.push(end) } });
    // The one switch, which a later change turns on.
    Object.assign(stack.host.opts, { lists: ['automations'] });
    await until(() => stack.host.relayMerged, 5000, 'merged');

    // The fake platform, with the templates and tokens `deploy` makes.
    const sprites = await startFakeSprites();
    closers.push(() => sprites.close());
    const admin = new SpritesHttp(sprites.fake.orgToken(), sprites.url);
    const workspaces = await ensureTemplate(admin, { stack: STACK, release: '1', policy: workspacePolicy() });
    const template = await ensureAutomationTemplate(admin, { stack: STACK, release: '1', vercelVersion: '59.10.0', policy: workspacePolicy() });
    const automation = await mintAutomationToken(admin, STACK);
    const tokens = await mintStackTokens(admin, { stack: STACK, release: '1', maxSprites: 10, projectTemplates: [template.name] });

    // The automation's machine: the machine's own code, with this computer's folders for its own.
    const pinDir = join(temp, 'pin');
    const vendorNet: VendorNet = { pinDir, listenHost: '127.0.0.1', tlsPort: vendorPort, hosts: null, platformCa: { bundle: join(temp, 'none'), extra: join(temp, 'none') }, mounts: `tmpfs ${temp} tmpfs rw 0 0` };
    const work = join(temp, 'work');
    const bin = join(temp, 'bin');
    mkdirSync(bin);
    writeFileSync(join(bin, 'osascript'), OSASCRIPT_STAND_IN, { mode: 0o755 });
    let macFolder = '';
    const standIn: SandboxMachine = {
      work,
      notifications: join(work, 'notifications'),
      user: { uid: process.getuid!(), gid: process.getgid!() },
      prefix: '',
      path: `${bin}:${process.env.PATH}`,
      prepare: () => {
        // The machine's home starts empty. Here it is the folder the Mac, now quit, left.
        rmSync(macFolder, { recursive: true, force: true });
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

    const env = JSON.stringify({ stack: STACK, release: '1', templateCheckpoint: workspaces.checkpoint, automations: { template: template.name, checkpoint: template.checkpoint, maxMonthlyCents: 2000 } });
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
        automations: { vendors: vendors.upstream, checkHome: () => {}, pollMs: 20 },
      },
    );
    closers.push(() => watcher.close());
    await until(() => routerPort > 0, 5000, 'the router');

    // The Mac: approves, claims, and quits.
    const { mac } = await approveAsOwner(stack);
    const onMac = automationMac(() => mac, { script: script(vendorPort) });
    closers.push(() => onMac.close());
    macFolder = onMac.folder;
    onMac.tap(mac);
    await onMac.automations.pass();
    await onMac.approve();
    expect(onMac.automations.view(onMac.id)).toMatchObject({ state: 'ready' });

    const beat = macAutomations(() => mac, () => onMac.cloudDir);
    closers.push(() => setScheduleGate(null));
    beat.start();
    // The Mac claims what it can run in the cloud, from its own record.
    await until(() => scheduleGate(onMac.id) !== null && beat.active(), 10_000, 'the Mac claiming');
    await beat.quit('quit');
    expect(ended).toEqual([]);

    // It falls due with the Mac away.
    clock.skew += 6 * 60_000;
    await until(() => ended.length > 0, 60_000, 'the run ending');

    const [end] = ended;
    expect(end).toMatchObject({ by: 'cloud', outcome: 'counted', reason: null, occurrence: { id: onMac.id } });
    expect(end!.grant.name).toBe('Stand-in check');
    expect(end!.result!.attempts).toEqual([{ status: 'exit0', output: expect.stringContaining('vendor 200 key ') }]);

    // The version's test run and then the run: each reached the vendor with the real key, from the host.
    const queries = vendors.seen.filter((s) => s.url === `/v1/projects/${PROJECT}/database/query`);
    expect(queries.map((s) => s.headers.authorization)).toEqual([`Bearer ${onMac.token}`, `Bearer ${onMac.token}`]);
    // The machine never held it: not in what it was sent, what it printed, or its disk and memory.
    expect(atMachine.length).toBeGreaterThan(4);
    const sprite = sprites.fake.get(automationSpriteName(STACK, onMac.id));
    const kept = [...sprite.disk.values(), ...sprite.tmpfs.values(), ...readdirSync(work, { recursive: true, withFileTypes: true }).flatMap((f) => (f.isFile() ? [readFileSync(join(f.parentPath, f.name), 'utf8')] : []))];
    for (const text of [...atMachine, ...kept, JSON.stringify(end)]) expect(text).not.toContain(onMac.token);
    expect(sprite.status).toBe('cold');

    // And the Mac can take it back: the cloud's set, with the source files that made it.
    // Kept after the alerts' handler was told, a moment later.
    await until(() => automationStore(stack.host).stateSet(onMac.id)?.from === 'cloud', 5000, 'the state kept');
    expect(automationStore(stack.host).stateSet(onMac.id)!.sources).toEqual([sourcesDigest(automationStore(stack.host).bundle(onMac.id)!.files)]);
    // The next run starts from the state this one left.
    const state = automationStore(stack.host).bundle(onMac.id)!.files.filter((f) => f.role === 'state');
    expect(state.map((f) => JSON.parse(Buffer.from(f.bytes, 'base64url').toString()))).toEqual([{ seen: [200] }]);
    // It printed something, so the host has one alert for it and the run in its history, stored before the state.
    const { alerts, runs } = alertsOf(stack.host).store.index();
    expect(runs).toMatchObject([{ automationId: onMac.id, ok: true, quiet: false, error: null }]);
    expect(alerts.filter((a) => a.kind === 'alert').map((a) => a.id)).toEqual([runs[0]!.alertId]);
    expect(stack.relayLog.join('\n')).not.toContain(onMac.token);
  });
});
