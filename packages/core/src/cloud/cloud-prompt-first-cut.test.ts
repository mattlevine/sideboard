/**
 * Prompt automations from end to end (docs/system/cloud-automations-prompts.md):
 * the owner Mac as the desktop wires it, switches one on and leaves one off,
 * then quits. A real relay, cloud host, Sprites pool, workspace host, egress
 * proxy, run folder, approved Python command and phone session. Sprites, the
 * vendors, Expo and the agent are stand-ins; every name, key and row is made up.
 * The jobs have no project, so no git is run here (cloud-prompt-run.test.ts
 * runs a project's with real git).
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { registerCloudPush } from '../../../../apps/mobile/push-plan.ts';
import { setScheduleGate } from '../orchestrator/schedule-gate.js';
import { heldForCloud } from '../orchestrator/schedule-gated.js';
import { fireSchedule } from '../orchestrator/schedule-runner.js';
import { EXPO_PUSH_URL } from '../remote/push.js';
import { setCommandSealKey } from '../store/command-definition.js';
import { listCommandReports } from '../store/command-reports.js';
import { promptCloudRecord } from '../store/schedule-prompt-cloud.js';
import { getSchedule, updateSchedule } from '../store/schedules.js';
import { listThreads, readThread } from '../store/thread-store.js';
import { madeUpJob } from './automation/inventory/inventory-fixtures.js';
import { macInventoryDeps } from './automation/inventory/inventory-deps.js';
import { macAutomationsPath } from './automation/mac-ledger.js';
import { macCloudRuns } from './automation/mac-automations.js';
import { macAutomations } from './automation/mac-wiring.js';
import { resumeSession } from './client/client-flows.js';
import type { CloudClient } from './client/cloud-client.js';
import { alertsOf } from './host/host-automation-alerts.js';
import { tickAutomations } from './host/host-automation-wiring.js';
import { promptStore } from './host/host-prompt-automation-store.js';
import { updateMacCloudState } from './mac-state.js';
import { openWs, startCloudStack, until, type CloudStack } from './testing/cloud-stack.js';
import { startFakeVendors, type VendorRequest } from './testing/connection-env.js';
import { addPhone, approveAsOwner } from './testing/flows.js';
import { startPromptSprites } from './testing/prompt-sprites.js';
import { seedSignIn } from './testing/sign-in.js';
import type { Stand } from './testing/stand-in-claude.js';

const PROJECT = 'abcdefghijklmnopqrst';
const PHONE_TOKEN = 'ExponentPushToken[made-up-phone]';
const ALERT = 'An automation has an alert';

const DB = `import json, os, urllib.parse, urllib.request
from datetime import datetime, timedelta, timezone

PROJECT = '${PROJECT}'

def ask(request):
    request.add_header('Authorization', 'Bearer ' + os.environ['SUPABASE_ACCESS_TOKEN'])
    return json.load(urllib.request.urlopen(request, timeout=30))

def query(sql):
    body = json.dumps({'query': sql, 'read_only': True}).encode()
    url = f'https://api.supabase.com/v1/projects/{PROJECT}/database/query'
    return ask(urllib.request.Request(url, data=body, headers={'Content-Type': 'application/json'}))

def logs(sql):
    end = datetime.now(timezone.utc)
    start = end - timedelta(hours=1)
    params = urllib.parse.urlencode({'sql': sql, 'iso_timestamp_start': start.isoformat(), 'iso_timestamp_end': end.isoformat()})
    return ask(urllib.request.Request(f'https://api.supabase.com/v1/projects/{PROJECT}/analytics/endpoints/logs?{params}'))
`;

const CHECK = `import json, os, sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import db

SEEN = os.path.join(HERE, 'seen.json')

seen = json.load(open(SEEN))
errors = db.logs("select count(*) from edge_logs where status >= 500")
beds = db.query("select id, moisture from beds where moisture < 20")
if beds:
    growers = db.query("select name from growers where active")
    print('LOW: bed', beds[0]['id'], 'for', growers[0]['name'])
else:
    print('OK')
with open(SEEN, 'w') as f:
    json.dump({'runs': seen['runs'] + 1}, f)
`;

/** What the made-up vendor answers, to the Mac's run and the cloud's alike. */
function answer(req: VendorRequest) {
  if (req.url.includes('/analytics/endpoints/logs')) return { body: { result: [{ count: 0 }] } };
  const { query } = JSON.parse(req.body) as { query: string };
  if (query.includes('from beds')) return { body: [{ id: 4, moisture: 7 }] };
  return { body: [{ name: 'A. Grower' }] };
}

/**
 * What a run asked of the vendor: each query as written, and each log read. The
 * host puts its own read-only opening in front of a query; it is taken off.
 */
function checked(requests: VendorRequest[]): string[] {
  return requests
    .map((req) => {
      const url = new URL(req.url, 'http://vendor');
      if (url.pathname.endsWith('/database/query')) return `query ${(JSON.parse(req.body) as { query: string }).query.replace(/^set transaction read only;\n[^\n]*\n/, '')}`;
      return `logs ${url.searchParams.get('sql')}`;
    })
    .sort();
}

/** The job as the Mac runs it: the same files, with this Mac's own token. */
async function runOnThisMac(root: string, copy: string, vendor: string, token: string): Promise<string> {
  cpSync(root, copy, { recursive: true });
  const shim = join(copy, '.shim');
  cpSync(root, shim, { recursive: true });
  writeFileSync(
    join(shim, 'sitecustomize.py'),
    `import os, urllib.request\n_open = urllib.request.urlopen\ndef _plain(request, *args, **kwargs):\n    request.full_url = request.full_url.replace('https://api.supabase.com', os.environ['MADE_UP_PLAIN'])\n    return _open(request, *args, **kwargs)\nurllib.request.urlopen = _plain\n`,
  );
  const { stdout } = await promisify(execFile)('python3', ['check.py'], { cwd: copy, env: { PATH: process.env.PATH, PYTHONPATH: shim, MADE_UP_PLAIN: vendor, SUPABASE_ACCESS_TOKEN: token } });
  return stdout.trim();
}

let temp: string;
let appData: string | undefined;
let closers: (() => unknown)[] = [];

beforeEach(() => {
  temp = mkdtempSync(join(tmpdir(), 'first-cut-'));
  appData = process.env.SIDEBOARD_APP_DATA;
  process.env.SIDEBOARD_APP_DATA = join(temp, 'app');
  setCommandSealKey(randomBytes(32));
});

afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  setScheduleGate(null);
  setCommandSealKey(null);
  if (appData === undefined) delete process.env.SIDEBOARD_APP_DATA;
  else process.env.SIDEBOARD_APP_DATA = appData;
  rmSync(temp, { recursive: true, force: true });
});

describe('a prompt automation switched on, its Mac then quit', { timeout: 120_000 }, () => {
  it('runs once in the cloud, checks what the Mac checks, tells the phone, and comes home with no turn', async () => {
    const token = `sbp_${randomBytes(20).toString('hex')}`;
    const vendor = await startFakeVendors();
    closers.push(() => vendor.close());
    vendor.route = answer;

    // The phone's pushes, as Expo is handed them.
    const pushes: { to: string; title: string; body: string }[] = [];
    const expo = (async (url: string | URL | Request, init?: RequestInit) => {
      if (String(url) !== EXPO_PUSH_URL) return fetch(url, init);
      pushes.push(...(JSON.parse(String(init?.body)) as typeof pushes));
      return new Response(JSON.stringify({ data: [] }), { status: 200 });
    }) as typeof fetch;

    const clock = { skew: 0 };
    const now = () => Date.now() + clock.skew;
    const stack: CloudStack = await startCloudStack({ fetchImpl: expo });
    closers.push(() => stack.close());
    await stack.startHost({
      now,
      pushTimes: { tickMs: 10, retryMs: 100 },
      lead: { leadTickMs: 1_000_000_000 },
      connections: { upstream: vendor.upstream },
    });
    await until(() => stack.host.relayMerged, 5000, 'host merged');
    const { mac } = await approveAsOwner(stack, [
      { id: 'connector:supabase', project: '', name: 'SUPABASE_ACCESS_TOKEN', kind: 'connector', version: 1, value: token, cloudOnly: false },
    ]);
    await until(() => stack.host.hostState === 'serving' && stack.host.relayLive(), 5000, 'host serving');
    seedSignIn(stack.host);
    const cloud = await startPromptSprites(stack.host, { temp, vendors: vendor.upstream });
    closers.push(() => cloud.close());

    const phone = await addPhone(stack, mac);
    expect(
      await registerCloudPush({ openSocket: openWs, relayUrl: stack.relayUrl, deviceId: stack.deviceId, secretKey: phone.device.secretKey, token: PHONE_TOKEN, on: true, sessionTokens: [stack.phoneSession] }),
    ).toBe(true);

    // ── This Mac: two jobs, each already run here twice ──────────────────────
    const files = { 'check.py': CHECK, 'db.py': DB, 'seen.json': '{"runs": 0}\n' };
    const runIt = (root: string) => `cd ${root} && python3 check.py`;
    const prompt = () => 'Run `python3 check.py` and tell me about any dry bed.';
    const on = madeUpJob(files, runIt, { prompt });
    const off = madeUpJob(files, runIt, { prompt });
    // Far enough apart that the time these steps add never reaches a second one: a slow machine takes many.
    for (const job of [on, off]) updateSchedule(job.id, { when: { kind: 'every', every: '12h' } });
    const onTheMac = await runOnThisMac(on.root, join(temp, 'as-on-the-mac'), vendor.upstream.supabase, token);
    expect(onTheMac).toBe('LOW: bed 4 for A. Grower');
    const macChecked = checked(vendor.requests.splice(0));
    expect(macChecked).toHaveLength(3);

    // Everything this Mac sends its host, as sent.
    const sent: string[] = [];
    const record = (client: CloudClient) => {
      const request = client.request.bind(client);
      client.request = (message, replyTypes, timeoutMs) => {
        sent.push(JSON.stringify(message));
        return request(message, replyTypes, timeoutMs);
      };
      return client;
    };
    record(mac);
    const cloudDir = join(temp, 'app', 'cloud');
    updateMacCloudState((s) => ({ ...s, ownerBound: { entryId: 'entry-1', relayAckAt: 1 } }), cloudDir);
    let connected: CloudClient | null = mac;
    /** One run of the app. Its gate is kept by the folder's name, so a relaunch names the same one another way. */
    const macSide = (folder = cloudDir) => {
      const runs = macCloudRuns({
        client: () => connected,
        dir: () => folder,
        now,
        pollMs: 1_000_000_000,
        mac: {
          tokens: () => ({ supabase: token }),
          choices: () => ({ macOnly: [], removed: [], seenRevokes: [] }),
          // A test machine's home is a temporary folder.
          copiesHome: () => true,
          defaultAgent: () => 'claude',
          inventory: () => ({
            ...macInventoryDeps(),
            connected: () => ({ supabase: true, vercel: false }),
            agent: async (input) => ({ files: input.files.map((f) => ({ path: f.path, keep: true, why: 'used' })) }),
          }),
          fetch: (async () => new Response(JSON.stringify([{ id: PROJECT, name: 'Greenhouse data' }]))) as typeof fetch,
        },
      });
      const automations = macAutomations(() => connected, () => folder);
      automations.start();
      return { runs, automations };
    };
    let desk = macSide();
    const gateListed = () => existsSync(macAutomationsPath(cloudDir)) && JSON.parse(readFileSync(macAutomationsPath(cloudDir), 'utf8')).listed === true;
    await desk.runs.pass();

    /** Time on both sides, and what each does about it. */
    const step = async (ms = 20_000) => {
      clock.skew += ms;
      tickAutomations(stack.host, ms);
      if (connected) await desk.runs.pass();
      await new Promise((r) => setTimeout(r, 25));
    };
    const stepUntil = async (done: () => boolean, what: string, ms?: number) => {
      for (let i = 0; i < 400; i += 1) {
        if (done()) return;
        await step(ms);
      }
      throw new Error(`never: ${what}\n${cloud.failed.join('\n')}\n${cloud.egress.join('\n')}`);
    };

    /** The stand-in agent: says what it found, and in a trial that it tried. */
    const answered = new Set<Stand>();
    const asAgent = setInterval(() => {
      for (const agent of cloud.agents) {
        if (answered.has(agent) || agent.wrote.length === 0) continue;
        answered.add(agent);
        void (async () => {
          const trial = agent.spec.argv.join('\n').includes('This chat is a trial run');
          if (trial) await agent.call('automation_trial_found', { tried: true });
          agent.reply('Bed 4 is dry.');
          agent.finish();
        })();
      }
    }, 20);
    closers.push(() => clearInterval(asAgent));

    // ── Switched on: one of the two ──────────────────────────────────────────
    let review = await desk.runs.prompts.review(on.id);
    if (review.unchecked.some((u) => !u.accepted)) review = await desk.runs.prompts.review(on.id, { ...review.answers, accepted: review.unchecked.map((u) => u.id) });
    expect(review.blockers).toEqual([]);
    expect(review.command).toContain('python3 check.py');
    // The screen names every query the command sends, the one it sends only on a finding among them.
    expect(review.queries.map((q) => `query ${q.text}`).sort()).toEqual(macChecked.filter((line) => line.startsWith('query ')));
    clock.skew += 11_000;
    desk.runs.prompts.approve(review.token);
    await stepUntil(() => desk.runs.prompts.view(on.id)?.state === 'ready', 'switched on after its trial');
    // The app has been open for more than a moment: its gate has heard the host, and wrote that down.
    await stepUntil(() => gateListed(), 'the gate heard the host', 100);

    // The trial ran the approved command for real, and passed.
    const trialRecord = promptStore(stack.host).trialRecord(on.id)!;
    expect(trialRecord.trial).toMatchObject({ state: 'passed', found: 'exercised' });
    expect(trialRecord.trial.report?.refused).toEqual([]);
    expect(checked(vendor.requests.splice(0))).toEqual(macChecked);
    expect(alertsOf(stack.host).store.index().runs).toEqual([]);
    expect(pushes.filter((p) => p.body === ALERT)).toEqual([]);
    expect(desk.runs.prompts.view(off.id)?.state).toBe('off');

    // ── The Mac quits ────────────────────────────────────────────────────────
    const chatsBefore = new Set(listThreads().map((t) => t.id));
    const agentsBefore = cloud.agents.length;
    await desk.automations.quit('quit');
    desk.runs.stop();
    connected = null;
    mac.close();
    setScheduleGate(null);
    // Another process of this Mac (`sideboard serve`, MCP, the CLI) has no gate, and still does not fire it.
    expect(heldForCloud(on.id)).toBe(true);
    await expect(fireSchedule(on.id)).rejects.toThrow(/cloud/i);
    expect(heldForCloud(off.id)).toBe(false);

    const runs = () => alertsOf(stack.host).store.index().runs;
    // Its next time comes.
    await step(12 * 60 * 60_000 + 60_000);
    await stepUntil(() => runs().length > 0, 'fired', 500);
    await stepUntil(() => pushes.some((p) => p.body === ALERT), 'the finding pushed', 500);
    for (let i = 0; i < 10; i += 1) await step(500);

    expect(runs()).toHaveLength(1);
    expect(runs()[0]).toMatchObject({ automationId: on.id, ok: true });
    expect(cloud.agents.length).toBe(agentsBefore + 1);
    // No check was dropped on the way to the cloud, and nothing was refused.
    expect(checked(vendor.requests.splice(0))).toEqual(macChecked);
    expect(cloud.egress.filter((line) => line.startsWith('refuse'))).toEqual([]);
    // No project, sealed, and the vendor's own name reached only through the host.
    expect(cloud.boots.at(-1)!.boot).toMatchObject({ repo: '', kind: 'automation', promptAutomation: { id: on.id, sealed: true } });
    const push = pushes.filter((p) => p.body === ALERT);
    expect(push.map((p) => p.to)).toEqual([PHONE_TOKEN]);
    // The one left off was never sent, and never fired.
    expect(sent.join('\n')).not.toContain(off.id);
    expect(sent.join('\n')).not.toContain(off.root);

    // ── The Mac comes back ───────────────────────────────────────────────────
    await resumeSession(mac);
    connected = mac;
    desk = macSide(`${cloudDir}/.`);
    await stepUntil(() => JSON.parse(readFileSync(join(on.root, 'seen.json'), 'utf8')).runs > 0, 'the state came back', 1000);
    await stepUntil(() => listThreads().some((t) => !chatsBefore.has(t.id)), 'the run’s chat arrived', 1000);
    await stepUntil(() => listCommandReports(on.id).length > 0, 'the alert in Needs you', 1000);
    await stepUntil(() => alertsOf(stack.host).store.index().alerts.every((a) => a.delivered), 'the alert acknowledged', 1000);
    for (let i = 0; i < 5; i += 1) await step(1000);
    // This Mac's own timer for the time the cloud ran, fired late as if it had just woken for it.
    const slot = Number(runs()[0]!.run.split(':').at(-1));
    await fireSchedule(on.id, { dueAt: slot });

    // The state the cloud's run left, over what this Mac had when it quit.
    expect(JSON.parse(readFileSync(join(on.root, 'seen.json'), 'utf8'))).toEqual({ runs: 1 });
    expect(readFileSync(join(off.root, 'seen.json'), 'utf8')).toBe('{"runs": 0}\n');
    expect(runs()).toHaveLength(1);
    const arrived = listThreads().filter((t) => !chatsBefore.has(t.id));
    expect(arrived).toHaveLength(1);
    const chat = readThread(arrived[0]!.id)!;
    expect(chat.messages.map((m) => m.text).join('\n')).toContain('Bed 4 is dry.');
    expect(chat.queue ?? []).toEqual([]);
    expect(chat.status).not.toBe('running');
    expect(getSchedule(on.id)!.runs.filter((run) => run.cloud).map((run) => run.threadId)).toEqual([arrived[0]!.id]);
    expect(listCommandReports(on.id)).toHaveLength(1);
    expect(listCommandReports(on.id)[0]!.text).toContain('LOW: bed 4');
    // Nothing fired twice: not in the cloud, and not here when the Mac was back.
    expect(cloud.agents.length).toBe(agentsBefore + 1);
    expect(vendor.requests).toEqual([]);
    expect(pushes.filter((p) => p.body === ALERT)).toHaveLength(1);
    expect(promptCloudRecord(off.id)).toBeNull();
    desk.runs.stop();
    await desk.automations.quit('quit');
  });
});
