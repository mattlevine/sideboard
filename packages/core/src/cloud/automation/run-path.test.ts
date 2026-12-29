import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { alertsOf } from '../host/host-automation-alerts.js';
import type { AutomationRunEnded } from '../host/host-automation-results.js';
import { automationStore } from '../host/host-automation-store.js';
import { sourcesDigest } from './grant.js';
import { automationSpriteName } from '../sprites/naming.js';
import { fakeVendors } from '../testing/automation-env.js';
import { automationMac } from '../testing/automation-mac.js';
import { SPRITE_STACK, startSpriteCloud } from '../testing/automation-sprite.js';
import { startCloudStack, until } from '../testing/cloud-stack.js';
import { approveAsOwner } from '../testing/flows.js';
import { scheduleGate, setScheduleGate } from '../../orchestrator/schedule-gate.js';
import { macAutomations } from './mac-wiring.js';

/**
 * One firing from end to end (F17): a Mac approves an automation and quits; the
 * cloud host claims it, forks a machine, and runs it there; the script's vendor
 * request comes back through the host, which holds the key; the result is kept
 * and its state written back. A real relay, host and router, the fake Sprites
 * API, fake vendors, and the machine's own code on this computer.
 */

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

    const stack = await startCloudStack();
    closers.push(() => stack.close());
    const clock = { skew: 0 };
    const ended: AutomationRunEnded[] = [];
    await stack.startHost({ now: () => Date.now() + clock.skew, lead: { leadTickMs: 50, onRunEnded: (end) => void ended.push(end) } });
    await until(() => stack.host.relayMerged, 5000, 'merged');

    const cloud = await startSpriteCloud(stack, { temp, vendors: vendors.upstream });
    closers.push(() => cloud.close());
    const { sprites, work, atMachine, vendorPort } = cloud;

    // The Mac: approves, claims, and quits.
    const { mac } = await approveAsOwner(stack);
    const onMac = automationMac(() => mac, { script: script(vendorPort) });
    closers.push(() => onMac.close());
    cloud.mac.folder = onMac.folder;
    onMac.tap(mac);
    await onMac.automations.pass();
    await onMac.approve();
    expect(onMac.automations.view(onMac.id)).toMatchObject({ state: 'untried', status: 'Sent. Not yet run in your cloud.' });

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
    const sprite = sprites.fake.get(automationSpriteName(SPRITE_STACK, onMac.id));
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

    // The Mac hears of the run, and only now does Cloud runs say it works.
    const look = async () => {
      onMac.clock.skew += 20_000;
      await onMac.automations.alerts.pass();
      return onMac.automations.view(onMac.id);
    };
    expect(await look()).toMatchObject({ state: 'ready', status: expect.stringContaining('Its last cloud run worked') });

    // An edit that cannot run: the cloud keeps the version before, and says so here.
    const before = automationStore(stack.host).rows()[0]!.version;
    // The stand-in machine shares the Mac's folder and leaves its own copy there, read only.
    rmSync(join(onMac.folder, 'check.py'), { force: true });
    writeFileSync(join(onMac.folder, 'check.py'), 'raise SystemExit(3)\n');
    await onMac.automations.pass();
    onMac.clock.skew += 11_000;
    await onMac.automations.pass();
    await until(() => automationStore(stack.host).rows()[0]!.version !== before, 10_000, 'the edit arriving');
    expect(await look()).toMatchObject({ state: 'untried', status: 'Sent. These files have not run in your cloud yet.' });
    clock.skew += 6 * 60_000;
    await until(() => ended.length > 1, 60_000, 'the next run ending');
    expect(await look()).toMatchObject({ state: 'failed', status: 'Last version failed its test run in your cloud, so your cloud still runs the version before.' });
  });
});
