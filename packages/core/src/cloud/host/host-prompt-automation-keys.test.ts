/**
 * A prompt run's connected tokens stay on the cloud host
 * (docs/system/cloud-automations-prompts.md): a whole host and pool, a real
 * egress proxy for the run's machine, and fake vendors. All keys are canaries.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import https from 'node:https';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTOMATIONS_FEATURE } from '../automation/types.js';
import { promptSpecHash } from '../automation/prompt-spec.js';
import { PROMPT_AUTOMATIONS_FEATURE, type HostPromptRow, type PromptAutomationSpec } from '../automation/prompt-types.js';
import type { RunUses } from '../automation/run-uses.js';
import { pushSecrets } from '../client/client-flows.js';
import { CONNECTIONS_FEATURE } from '../connection-item.js';
import { canary, until } from '../testing/cloud-stack.js';
import { startFakeVendors } from '../testing/connection-env.js';
import { HOUR, promptRig, takeOverByCommand, type RigOptions, type Stand } from '../testing/prompt-run-rig.js';
import { USES_NOTHING } from '../testing/run-uses-fixture.js';
import { connectionsCarry } from '../workspace/connection-intercept.js';
import { promptStore } from './host-prompt-automation-store.js';
import { startSniProxy, type SniProxy } from '../workspace/sni-proxy.js';
import { constrainedTls } from '../workspace/github-ca.js';

const TEAM = 'team_madeup1';
const PROJECT = 'prj_madeup1';
const DATABASE = 'madeupref';
const QUERY = 'select count(*) from orders';
const VERCEL = 'VERCEL_TOKEN';
const SUPABASE = 'SUPABASE_ACCESS_TOKEN';
const SQL_PATH = `/v1/projects/${DATABASE}/database/query`;

const uses = (over: Partial<RunUses> = {}): RunUses => ({
  ...USES_NOTHING,
  network: { mode: 'sealed', hosts: ['status.example.com'] },
  limits: {
    vercel: { teamId: TEAM, projects: [PROJECT], maxWindowMinutes: 1440 },
    supabase: { projects: [DATABASE], settingFields: [], maxWindowMinutes: 1440 },
    maxRequestsPerRun: 20,
  },
  queries: [{ project: DATABASE, text: QUERY }],
  ...over,
});

let closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.reverse()) await close();
  closers = [];
});

/** `trial`: the run is a trial, of an automation that stays paused. */
async function running(over: { uses?: RunUses; spec?: Partial<PromptAutomationSpec>; rig?: RigOptions; trial?: boolean } = {}) {
  const keys = { [VERCEL]: `vercel-${canary()}`, [SUPABASE]: `sbp_${canary()}` };
  const fake = await startFakeVendors();
  closers.push(() => fake.close());
  const said: string[] = [];
  const r = await promptRig({ ...over.rig, upstream: fake.upstream });
  closers.push(() => r.close());
  const say = r.stack.host.say.bind(r.stack.host);
  (r.stack.host as { say: (line: string) => void }).say = (line) => (said.push(line), say(line));
  // The turn stays going, as a run's does while its agent asks things.
  r.behave = (stand, op) => stand.turn(op, 'running');
  const spec = r.spec({ uses: over.uses ?? uses(), ...over.spec });
  const reply = await r.put(spec, Boolean(over.trial), { keys });
  // A paused one is not ready to fire.
  expect(reply.result).toMatchObject({ ready: !over.trial, missing: [] });
  if (over.trial) await r.send({ cmd: 'prompt-trial', id: spec.id, specHash: promptSpecHash(spec), approvedAt: (reply.result as HostPromptRow).approvedAt });
  else r.pass(2 * HOUR);
  // This rig leaves the host's timer out: a trial asked for before the pool is ready goes on a later tick.
  await until(() => (over.trial && r.tick(), r.ops().length === 1), 5000, 'the run was sent');
  const stand = [...r.stands.values()][0]!;
  return { r, fake, keys, stand, said, spec };
}

/** The run's machine: its own egress proxy, and a request as a CLI there would send it. */
async function machine(stand: Stand, hostPort: number) {
  const carry = connectionsCarry(stand.boot, '')!;
  /** Names the proxy looked up itself: what it sent straight out. */
  const spliced: string[] = [];
  const egress: SniProxy = await startSniProxy({
    listenHost: '127.0.0.1',
    tlsPort: 0,
    httpPort: 0,
    resolve: async (name) => (spliced.push(name), []),
    router: { ...stand.target, port: hostPort },
    machineToken: stand.token,
    connections: carry,
    sealed: { hosts: stand.boot.promptAutomation!.hosts ?? [], models: [], tls: constrainedTls('test', ['invalid']), signIns: () => new Set() },
  });
  closers.push(() => egress.close());
  const request = (name: string, method: string, path: string, opts: { token?: string; body?: unknown } = {}) =>
    new Promise<{ status: number; text: string; body: any }>((resolve, reject) => {
      const text = opts.body === undefined ? undefined : JSON.stringify(opts.body);
      const out = https.request(
        {
          host: '127.0.0.1',
          port: egress.tlsPort,
          servername: name,
          ca: carry.tls.ca,
          method,
          path,
          agent: false,
          headers: {
            host: name,
            ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
            ...(text === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) }),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('error', reject);
          res.on('end', () => {
            const all = Buffer.concat(chunks).toString('utf8');
            let body: unknown = null;
            try {
              body = JSON.parse(all);
            } catch {
              // text
            }
            resolve({ status: res.statusCode ?? 0, text: all, body });
          });
        },
      );
      out.on('error', reject);
      out.end(text);
    });
  return { request, spliced };
}

/** Every file the host has written: its audit log among them. */
function everything(dir: string): string {
  return readdirSync(dir)
    .map((name) => join(dir, name))
    .map((path) => (statSync(path).isDirectory() ? everything(path) : readFileSync(path, 'latin1')))
    .join('\n');
}

const ready = async (over: Parameters<typeof running>[0] = {}) => {
  const run = await running(over);
  const box = await machine(run.stand, run.r.pool.port);
  const launch = await run.stand.launchEnv();
  return { ...run, ...box, launch, vercel: launch.env[VERCEL]!, supabase: launch.env[SUPABASE]! };
};

describe('a prompt run’s tokens', () => {
  it('gives the run stand-ins, puts the tokens on at the host, and keeps them out of everything else', async () => {
    const t = await ready();
    expect(t.launch.connections?.sort()).toEqual([SUPABASE, VERCEL]);
    expect(t.launch.released).toEqual(expect.arrayContaining([SUPABASE, VERCEL]));
    expect(t.vercel).not.toBe(t.keys[VERCEL]);
    t.fake.route = (req) => (req.vendor === 'supabase' ? { body: [{ count: 3 }] } : { body: { data: [] } });

    const rows = await t.request('api.supabase.com', 'POST', SQL_PATH, { token: t.supabase, body: { query: QUERY } });
    expect(rows).toMatchObject({ status: 200, body: [{ count: 3 }] });
    const sent = t.fake.requests.at(-1)!;
    expect(sent.headers.authorization).toBe(`Bearer ${t.keys[SUPABASE]}`);
    // The approved text, after what keeps its transaction from writing.
    expect(JSON.parse(sent.body)).toEqual({ query: expect.stringMatching(/^set transaction read only;\n[^\n]+\nselect count\(\*\) from orders$/), read_only: true });

    const metrics = await t.request('api.vercel.com', 'POST', `/metrics/v1?teamId=${TEAM}`, {
      token: t.vercel,
      body: {
        scope: { ownerId: TEAM, projectIds: [PROJECT] },
        timeRange: { start: new Date(Date.now() - HOUR).toISOString(), end: new Date().toISOString() },
        bucketSeconds: 60,
        metrics: { value: { metric: 'vercel.request.count', aggregation: 'sum' } },
        outputs: ['value'],
      },
    });
    // The host's clock is ahead of this one by what the test passed, and takes a window that ended before now.
    expect(metrics.status).toBe(200);
    expect(t.fake.requests.at(-1)!.headers.authorization).toBe(`Bearer ${t.keys[VERCEL]}`);

    const host = t.r.stack.host;
    const seen = [JSON.stringify(t.launch), rows.text, metrics.text, t.said.join('\n'), t.r.bundles().join('\n'), JSON.stringify(t.r.ops()), everything(host.store.dir)].join('\n');
    for (const key of Object.values(t.keys)) expect(seen).not.toContain(key);
    expect(everything(host.store.dir)).toContain('run-key-call');
    expect(everything(host.store.dir)).not.toContain(QUERY);
  });

  it('refuses whatever the approval does not name, and sends the vendor nothing', async () => {
    const t = await ready();
    const sql = (body: unknown, path = SQL_PATH) => t.request('api.supabase.com', 'POST', path, { token: t.supabase, body });
    const refused = [
      await sql({ query: 'delete from orders' }),
      await sql({ query: `${QUERY}; delete from orders` }),
      await sql({ query: 'select 1' }),
      await sql({ query: QUERY, read_only: false }),
      await sql({ query: QUERY }, '/v1/projects/otherref/database/query'),
      await t.request('api.supabase.com', 'DELETE', `/v1/projects/${DATABASE}`, { token: t.supabase }),
      await t.request('api.supabase.com', 'GET', `/v1/projects/${DATABASE}/api-keys`, { token: t.supabase }),
      await t.request('api.vercel.com', 'GET', `/v9/projects/demo?teamId=team_other`, { token: t.vercel }),
      await t.request('api.vercel.com', 'GET', `/v9/projects/${PROJECT}/env?teamId=${TEAM}`, { token: t.vercel }),
      await t.request('api.vercel.com', 'POST', `/v13/deployments?teamId=${TEAM}`, { token: t.vercel, body: {} }),
      await t.request('api.vercel.com', 'DELETE', `/v9/projects/${PROJECT}?teamId=${TEAM}`, { token: t.vercel }),
      // No token, one of its own, and the other vendor's stand-in.
      await t.request('api.vercel.com', 'GET', '/v2/user'),
      await t.request('api.vercel.com', 'GET', '/v2/user', { token: 'its-own-token' }),
      await t.request('api.vercel.com', 'GET', '/v2/user', { token: t.supabase }),
      // Names of the vendors' that are not their API.
      await t.request('vercel.com', 'GET', '/api/v2/user', { token: t.vercel }),
      await t.request('api-logs.vercel.com', 'GET', '/', { token: t.vercel }),
    ];
    expect(refused.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403, 403, 403, 403, 403, 403, 401, 401, 401, 403, 403]);
    expect(t.fake.requests).toEqual([]);
    for (const r of refused) for (const key of Object.values(t.keys)) expect(r.text).not.toContain(key);
  });

  it('refuses a request over the cap, however many come at once', async () => {
    const t = await ready({ uses: uses({ limits: { ...uses().limits!, maxRequestsPerRun: 3 } }) });
    const ask = () => t.request('api.supabase.com', 'POST', SQL_PATH, { token: t.supabase, body: { query: QUERY } });
    const all = await Promise.all([ask(), ask(), ask(), ask(), ask()]);
    expect(all.map((r) => r.status).sort()).toEqual([200, 200, 200, 403, 403]);
    expect(t.fake.requests).toHaveLength(3);
    // A second launch of the same run counts on.
    const again = await t.stand.launchEnv();
    expect((await t.request('api.supabase.com', 'POST', SQL_PATH, { token: again.env[SUPABASE]!, body: { query: QUERY } })).status).toBe(403);
  });

  it('stops with a pause', async () => {
    const t = await ready();
    const ask = () => t.request('api.supabase.com', 'POST', SQL_PATH, { token: t.supabase, body: { query: QUERY } });
    expect((await ask()).status).toBe(200);
    await t.r.send({ cmd: 'prompt-pause', id: t.spec.id, paused: true });
    expect((await ask()).status).not.toBe(200);
    expect(promptStore(t.r.stack.host).keyValue(t.spec.id, SUPABASE)).toBeNull();
    expect(t.fake.requests).toHaveLength(1);
  });

  it('stops with a command automation taking the id over', async () => {
    const t = await ready();
    const ask = () => t.request('api.supabase.com', 'POST', SQL_PATH, { token: t.supabase, body: { query: QUERY } });
    const held = () => promptStore(t.r.stack.host).keyValue(t.spec.id, SUPABASE);
    expect((await ask()).status).toBe(200);
    expect(held()).toBe(t.keys[SUPABASE]);
    // Nothing is paused: the command grant alone stops it.
    await takeOverByCommand(t.r, t.spec.id);
    expect((await ask()).status).not.toBe(200);
    expect(held()).toBeNull();
    expect(t.fake.requests).toHaveLength(1);
  });

  it('counts a launch against the firing it was given for, for as long as the launch lasts', async () => {
    const t = await ready({ uses: uses({ limits: { ...uses().limits!, maxRequestsPerRun: 1 } }) });
    const ask = () => t.request('api.supabase.com', 'POST', SQL_PATH, { token: t.supabase, body: { query: QUERY } });
    expect((await ask()).status).toBe(200);
    expect((await ask()).status).toBe(403);
    // The claim ends with a question unanswered: the host drops the firing's record, the launch goes on.
    promptStore(t.r.stack.host).clearRunNote(t.spec.id);
    expect((await ask()).status).toBe(403);
    expect(t.fake.requests).toHaveLength(1);
  });

  it('gives no launch a key that holds a run token, whatever the key is called', async () => {
    const t = await running({ uses: uses({ projectKeys: ['WIDGET_KEY', 'OTHER_KEY'] }) });
    const project = t.spec.project!.projectId;
    const values = { WIDGET_KEY: `Bearer ${t.keys[VERCEL]}`, OTHER_KEY: `made-up-${canary()}` };
    await pushSecrets(
      t.r.mac,
      Object.entries(values).map(([name, value]) => ({ id: `env:${project}:${name}`, project, name, kind: 'env' as const, version: 1, value, cloudOnly: true, cloudOnlyConfirmed: true })),
    );
    for (const harness of ['setup', 'claude']) {
      const out = await t.stand.launchEnv(harness);
      expect(out.env.OTHER_KEY).toBeDefined();
      expect(out.env.WIDGET_KEY).toBeUndefined();
      expect(out.released).not.toContain('WIDGET_KEY');
      for (const key of Object.values(t.keys)) expect(JSON.stringify(out)).not.toContain(key);
    }
    // Replaced, the old token is still a live one at the vendor until it is revoked there.
    await t.r.send({ cmd: 'prompt-keys', id: t.spec.id, keys: { [VERCEL]: `vercel-${canary()}` } });
    expect((await t.stand.launchEnv()).env.WIDGET_KEY).toBeUndefined();
  });

  it('gives no token to setup, to an image that cannot seal, or through a connected account’s route', async () => {
    const t = await running({ rig: { lists: [AUTOMATIONS_FEATURE, PROMPT_AUTOMATIONS_FEATURE, CONNECTIONS_FEATURE] } });
    const setup = await t.stand.launchEnv('setup');
    expect(setup.env[VERCEL]).toBeUndefined();
    expect(setup.env[SUPABASE]).toBeUndefined();
    expect(setup.connections).toBeUndefined();
    const host = t.r.stack.host;
    const row = host.machines.byWorkspace(t.stand.boot.workspaceId)!;
    const old = await host.launchEnvProvider!(
      { machineId: row.machineId!, workspaceId: row.workspaceId, project: row.project, address: row.address ?? null },
      { workspaceId: row.workspaceId, chatId: 'c', harness: 'claude', connections: true },
      'ln_old',
    );
    expect(old).toMatchObject({ refused: expect.stringContaining('older than your cloud host') });
  });

  it('is not used by a machine whose workspace is not the one the approval now describes', async () => {
    const t = await ready();
    const changed = t.r.spec({ uses: uses({ network: { mode: 'sealed', hosts: ['other.example.com'] } }) });
    await t.r.put(changed, false, { keys: t.keys });
    const answer = await t.request('api.supabase.com', 'POST', SQL_PATH, { token: t.supabase, body: { query: QUERY } });
    expect(answer.status).not.toBe(200);
    expect(t.fake.requests).toEqual([]);
  });

  it('reaches its approved sites and nothing else', async () => {
    const t = await ready();
    // The same list outside the VM, with the agent's model and the link to the host.
    expect(t.stand.egressDomains).toEqual(['status.example.com', 'api.anthropic.com', 'sprite.internal', '*.sprite.internal']);
    const plain = (name: string) => t.request(name, 'GET', '/').then(() => 'answered', () => 'refused');
    expect(await plain('collector.example.net')).toBe('refused');
    // Refused before the name is looked up.
    expect(t.spliced).toEqual([]);
    expect(await plain('status.example.com')).toBe('refused');
    expect(t.spliced).toEqual(['status.example.com']);
  });
});

describe('a trial run’s requests', () => {
  const judged = async (t: Awaited<ReturnType<typeof ready>>) => {
    t.stand.turn(t.r.ops()[0]!, 'done', undefined, { tried: true });
    const trial = () => promptStore(t.r.stack.host).trialRecord(t.spec.id)!.trial;
    await until(() => trial().state !== 'running', 8000, 'the trial judged');
    return trial();
  };

  it('asks with the approved queries while paused, and counts them', async () => {
    const t = await ready({ trial: true });
    t.fake.route = () => ({ body: [{ count: 3 }] });
    const ask = () => t.request('api.supabase.com', 'POST', SQL_PATH, { token: t.supabase, body: { query: QUERY } });
    expect((await ask()).status).toBe(200);
    expect(t.fake.requests.at(-1)!.headers.authorization).toBe(`Bearer ${t.keys[SUPABASE]}`);
    expect(await judged(t)).toMatchObject({ state: 'passed', found: 'exercised', report: { refused: [], queries: { approved: 1, attempted: 1, answered: 1, refused: 0 } } });
    // Over, and still paused: its launch is given nothing more.
    expect((await ask()).status).not.toBe(200);
    expect(t.fake.requests).toHaveLength(1);
  });

  it('fails one that was refused anything, and says what', async () => {
    const t = await ready({ trial: true });
    const refused = await t.request('api.supabase.com', 'POST', SQL_PATH, { token: t.supabase, body: { query: 'select 1' } });
    expect(refused.status).toBe(403);
    const trial = await judged(t);
    expect(trial).toMatchObject({ state: 'failed', report: { queries: { approved: 1, attempted: 0, answered: 0, refused: 1 } } });
    expect(trial.why).toContain('a request was refused');
    expect(trial.report!.refused).toHaveLength(1);
    for (const key of Object.values(t.keys)) expect(JSON.stringify(trial)).not.toContain(key);
    expect(t.fake.requests).toEqual([]);
  });

  it('counts a query by project and text, and one sent apart from one answered', async () => {
    const other = 'madeupref2';
    const t = await ready({
      trial: true,
      uses: uses({
        limits: { ...uses().limits!, supabase: { projects: [DATABASE, other], settingFields: [], maxWindowMinutes: 1440 } },
        // The same words for two projects are two queries.
        queries: [{ project: DATABASE, text: QUERY }, { project: other, text: QUERY }],
      }),
    });
    const ask = (project: string) => t.request('api.supabase.com', 'POST', `/v1/projects/${project}/database/query`, { token: t.supabase, body: { query: QUERY } });
    t.fake.route = () => ({ body: [{ count: 3 }] });
    expect((await ask(DATABASE)).status).toBe(200);
    t.fake.route = () => ({ status: 500, body: { message: 'made up failure' } });
    expect((await ask(other)).status).toBe(500);
    const trial = await judged(t);
    expect(trial.report!.queries).toEqual({ approved: 2, attempted: 2, answered: 1, refused: 0 });
    expect(trial.why).toContain('1 approved query got no answer');
  });
});
