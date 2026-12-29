import { execFile, execFileSync } from 'node:child_process';
import https from 'node:https';
import { afterEach, describe, expect, it } from 'vitest';
import type { AutomationQuery } from './automation/types.js';
import { AUTOMATION_KEY_NAMES } from './host/automation-rules.js';
import { openAutomationRun } from './host/automation-inject.js';
import { bundle, grant, KEYS, PROJECT, startAutomationEnv, TEAM, type AutomationEnv } from './testing/automation-env.js';
import { until } from './testing/cloud-stack.js';
import { startSniProxy } from './workspace/sni-proxy.js';
import { isVendorHost, PLACEHOLDER_PREFIX } from './workspace/wire.js';

/**
 * An automation's keys stay on the cloud host (docs/system/cloud-automations-keys.md):
 * through a real router and egress proxy, to a fake Supabase and Vercel.
 */

const SUPABASE = 'api.supabase.com';
const VERCEL = 'api.vercel.com';
const SQL = 'select count(*) from orders';
const LOGS = "select event_message from logs where source = 'edge_logs' limit 10";
const sqlPath = (project = PROJECT) => `/v1/projects/${project}/database/query`;

const iso = (agoMinutes: number) => new Date(Date.now() - agoMinutes * 60_000).toISOString();
const logsPath = (from: number, to: number, sql = LOGS) => `/v1/projects/${PROJECT}/analytics/endpoints/logs?${new URLSearchParams({ sql, iso_timestamp_start: iso(from), iso_timestamp_end: iso(to) })}`;

/** The two bodies `vercel metrics` sends (CLI 59.10.0). */
const platform = (from: number, to: number, over: Record<string, unknown> = {}) => ({ scope: { type: 'owner', ownerId: TEAM }, metric: 'vercel.request.count', aggregation: 'sum', startTime: iso(from), endTime: iso(to), granularity: { minutes: 1 }, limit: 10, ...over });
const custom = (from: number, to: number, over: Record<string, unknown> = {}) => ({
  scope: { ownerId: TEAM, projectIds: ['prj_1'] },
  timeRange: { start: iso(from), end: iso(to) },
  bucketSeconds: 300,
  groupBy: ['route'],
  metrics: { value: { metric: 'acme.orders', aggregation: 'sum' }, __seriesCount: { metric: 'acme.orders', aggregation: 'count' } },
  outputs: ['value'],
  seriesSelection: { limit: 10, mode: 'exact', rankBy: [{ metric: '__seriesCount', direction: 'desc' }] },
  ...over,
});
const LEGACY = `/v2/observability/query?teamId=${TEAM}`;
const CUSTOM = `/metrics/v1?teamId=${TEAM}`;

let env: AutomationEnv | null = null;
afterEach(async () => {
  await env?.close();
  env = null;
});

async function setup(opts: Parameters<typeof startAutomationEnv>[0] = {}) {
  env = await startAutomationEnv(opts);
  const m = await env.machine();
  return { env, m };
}

describe('an automation’s keys stay on the cloud host', () => {
  it('gives the sandbox placeholders only, and puts the real key in on the host', async () => {
    const { env, m } = await setup();
    const run = env.open('record');
    const { SUPABASE_ACCESS_TOKEN: supabase, VERCEL_TOKEN: vercel } = run.env;
    // Word characters only: `vercel` refuses a `--token` or `VERCEL_TOKEN` with anything else.
    for (const value of [supabase, vercel]) expect(value).toMatch(new RegExp(`^${PLACEHOLDER_PREFIX}[0-9a-f]{48}$`));
    expect(run.env.SSL_CERT_FILE).toMatch(/vendor-ca-bundle\.pem$/);
    expect(run.env.NODE_EXTRA_CA_CERTS).toMatch(/vendor-extra-ca\.pem$/);
    for (const key of Object.values(KEYS)) expect(JSON.stringify(run.env)).not.toContain(key);

    const out = await m.request(SUPABASE, 'POST', sqlPath(), { token: supabase, body: { query: SQL, read_only: true }, headers: { cookie: 'a=b', 'x-extra': 'from-the-sandbox' } });
    expect(out.status).toBe(200);
    expect(out.headers['set-cookie']).toBeUndefined();
    const [sent] = env.vendors.seen;
    expect(sent).toMatchObject({ vendor: 'supabase', method: 'POST', url: sqlPath(), body: JSON.stringify({ query: SQL, read_only: true }) });
    expect(sent!.headers.authorization).toBe(`Bearer ${KEYS.SUPABASE_ACCESS_TOKEN}`);
    expect(sent!.headers.cookie).toBeUndefined();
    expect(sent!.headers['x-extra']).toBeUndefined();
    expect(run.close()).toEqual({ refused: [], queries: [{ kind: 'sql', project: PROJECT, text: SQL }] });
  }, 30_000);

  it('refuses other SQL, a write, another path or project, in a test run and after it', async () => {
    const { env, m } = await setup();
    const test = env.open('record');
    const token = test.env.SUPABASE_ACCESS_TOKEN;
    expect((await m.request(SUPABASE, 'POST', sqlPath(), { token, body: { query: SQL, read_only: true } })).status).toBe(200);
    const post = (path: string, body: unknown) => m.request(SUPABASE, 'POST', path, { token, body });
    const refusals = [
      await post(sqlPath(), { query: 'delete from orders', read_only: false }),
      await post(sqlPath(), { query: SQL }),
      await post(sqlPath(), { query: SQL, read_only: 'true' }),
      await post(sqlPath(), { query: SQL, read_only: true, parameters: ['x'] }),
      await post(sqlPath(), { query: SQL, read_only: true, disable_statement_timeout: true }),
      await post(sqlPath('zzzzzzzzzzzzzzzzzzzz'), { query: SQL, read_only: true }),
      await post(`/v1/projects/${PROJECT}/database/query/read-only`, { query: SQL }),
      await post(`${sqlPath()}?extra=1`, { query: SQL, read_only: true }),
      await m.request(SUPABASE, 'PATCH', `/v1/projects/${PROJECT}/config/auth`, { token, body: { disable_signup: false } }),
      await m.request(SUPABASE, 'GET', '/v1/projects', { token }),
      await m.request(SUPABASE, 'GET', `/v1/projects/${PROJECT}/api-keys`, { token }),
      await m.request(SUPABASE, 'GET', `/v1/projects/${PROJECT}/%63onfig/auth`, { token }),
    ];
    expect(refusals.map((r) => r.status)).toEqual(refusals.map(() => 403));
    const recorded = test.close();
    expect(recorded.refused).toHaveLength(refusals.length);
    expect(recorded.queries).toEqual([{ kind: 'sql', project: PROJECT, text: SQL }]);
    expect(env.vendors.seen).toHaveLength(1);

    const live = env.open(recorded.queries);
    const again = live.env.SUPABASE_ACCESS_TOKEN;
    expect((await m.request(SUPABASE, 'POST', sqlPath(), { token: again, body: { query: SQL, read_only: true } })).status).toBe(200);
    const other = await m.request(SUPABASE, 'POST', sqlPath(), { token: again, body: { query: 'select * from users', read_only: true } });
    expect(other.status).toBe(403);
    expect(other.body.message).toContain('tested with');
    // One refused request: the run is reported as such, whatever the script printed.
    expect(live.close().refused).toEqual([expect.stringContaining('not one of the queries')]);
    expect(env.vendors.seen).toHaveLength(2);
    // Audited, without the query text.
    const audited = env.audits('automation-refused');
    expect(audited.length).toBeGreaterThanOrEqual(refusals.length + 1);
    expect(JSON.stringify(env.stack.host.store.audit())).not.toContain('select * from users');
  }, 30_000);

  it('cuts the project setting to the approved fields', async () => {
    const { env, m } = await setup();
    const run = env.open('record');
    const out = await m.request(SUPABASE, 'GET', `/v1/projects/${PROJECT}/config/auth`, { token: run.env.SUPABASE_ACCESS_TOKEN });
    expect(out.body).toEqual({ site_url: 'https://app.example', disable_signup: true });
    // A failed read passes no body on.
    env.vendors.answers.set(`/v1/projects/${PROJECT}/config/auth`, { status: 500, body: { smtp_pass: 'smtp-secret' } });
    const failed = await m.request(SUPABASE, 'GET', `/v1/projects/${PROJECT}/config/auth`, { token: run.env.SUPABASE_ACCESS_TOKEN });
    expect(failed.status).toBe(500);
    expect(failed.text).not.toContain('smtp-secret');
    expect(run.close()).toEqual({ refused: [expect.stringContaining('answered 500')], queries: [{ kind: 'setting', project: PROJECT, text: 'config/auth' }, { kind: 'setting', project: PROJECT, text: 'config/auth' }] });
  }, 30_000);

  it('lets a later time window through, and nothing wider than approved', async () => {
    const { env, m } = await setup();
    const test = env.open('record');
    const t = test.env;
    const ok = [
      await m.request(SUPABASE, 'GET', logsPath(30, 15), { token: t.SUPABASE_ACCESS_TOKEN }),
      await m.request(VERCEL, 'POST', LEGACY, { token: t.VERCEL_TOKEN, body: platform(120, 60) }),
      await m.request(VERCEL, 'POST', CUSTOM, { token: t.VERCEL_TOKEN, body: custom(125, 5) }),
    ];
    expect(ok.map((r) => r.status)).toEqual([200, 200, 200]);
    const recorded = test.close();
    expect(recorded.refused).toEqual([]);
    expect(recorded.queries.map((q) => [q.kind, q.project])).toEqual([['log', PROJECT], ['metrics', ''], ['metrics', 'prj_1']]);
    expect(recorded.queries[1]!.text).not.toContain('startTime');

    const live = env.open(recorded.queries);
    const l = live.env;
    // A real firing, later: the same queries over other times, the bucket size with them.
    const later = [
      await m.request(SUPABASE, 'GET', logsPath(10, 0), { token: l.SUPABASE_ACCESS_TOKEN }),
      await m.request(VERCEL, 'POST', LEGACY, { token: l.VERCEL_TOKEN, body: platform(20, 0, { granularity: { minutes: 5 } }) }),
      await m.request(VERCEL, 'POST', CUSTOM, { token: l.VERCEL_TOKEN, body: custom(60, 0, { bucketSeconds: 60 }) }),
    ];
    expect(later.map((r) => r.status)).toEqual([200, 200, 200]);
    const bad = [
      await m.request(SUPABASE, 'GET', logsPath(90, 0), { token: l.SUPABASE_ACCESS_TOKEN }),
      await m.request(SUPABASE, 'GET', logsPath(0, 10), { token: l.SUPABASE_ACCESS_TOKEN }),
      await m.request(SUPABASE, 'GET', logsPath(10, -60), { token: l.SUPABASE_ACCESS_TOKEN }),
      await m.request(SUPABASE, 'GET', `/v1/projects/${PROJECT}/analytics/endpoints/logs?${new URLSearchParams({ sql: LOGS })}`, { token: l.SUPABASE_ACCESS_TOKEN }),
      await m.request(SUPABASE, 'GET', `${logsPath(10, 0)}&sql=select+1`, { token: l.SUPABASE_ACCESS_TOKEN }),
      await m.request(SUPABASE, 'GET', `${logsPath(10, 0)}&lql=x`, { token: l.SUPABASE_ACCESS_TOKEN }),
      await m.request(VERCEL, 'POST', LEGACY, { token: l.VERCEL_TOKEN, body: platform(500, 0) }),
      await m.request(VERCEL, 'POST', CUSTOM, { token: l.VERCEL_TOKEN, body: custom(60, 0, { bucketSeconds: 86_400 }) }),
      // Filters, grouping and the row limit are fixed.
      await m.request(VERCEL, 'POST', LEGACY, { token: l.VERCEL_TOKEN, body: platform(60, 0, { limit: 11 }) }),
      await m.request(VERCEL, 'POST', LEGACY, { token: l.VERCEL_TOKEN, body: platform(60, 0, { filter: 'region eq \'iad1\'' }) }),
      await m.request(VERCEL, 'POST', CUSTOM, { token: l.VERCEL_TOKEN, body: custom(60, 0, { groupBy: ['region'] }) }),
    ];
    expect(bad.map((r) => r.status)).toEqual(bad.map(() => 403));
    expect(live.close().refused).toHaveLength(bad.length);
  }, 30_000);

  it('lets `vercel metrics` look up its team, project and schema, and nothing that could write', async () => {
    const { env, m } = await setup();
    const run = env.open('record');
    const token = run.env.VERCEL_TOKEN;
    const get = (path: string) => m.request(VERCEL, 'GET', path, { token });

    // Who the token is comes from the host: no vendor request, so no email or billing reaches the run.
    expect((await get('/v2/user')).body.user).toMatchObject({ defaultTeamId: TEAM, email: '' });
    expect(env.vendors.seen).toEqual([]);
    expect((await get('/v1/teams')).body).toEqual({ teams: [{ id: TEAM, slug: 'acme', name: 'Acme' }], pagination: { count: 1, next: null, prev: null } });
    expect((await get(`/teams/${TEAM}?teamId=${TEAM}`)).body).toEqual({ id: TEAM, slug: 'acme', name: 'Acme' });
    const project = await get(`/v9/projects/web?teamId=${TEAM}`);
    expect(project.body).toEqual({ id: 'prj_1', name: 'web', accountId: TEAM });
    expect((await get(`/v2/observability/schema/vercel.request.count?teamId=${TEAM}`)).status).toBe(200);
    expect((await get(`/metrics/v1?limit=250&kind=custom&search=acme.orders&teamId=${TEAM}`)).status).toBe(200);

    const refused = [
      await get('/teams/team_other'),
      await get('/v9/projects/web'),
      await get(`/v9/projects/web/env?teamId=${TEAM}`),
      await get(`/v2/observability/schema/vercel.request.count?teamId=team_other`),
      await get(`/v2/observability/schema/vercel.request.count?teamId=${TEAM}&slug=other`),
      await get(`/v6/deployments?teamId=${TEAM}`),
      await m.request(VERCEL, 'DELETE', `/v9/projects/web?teamId=${TEAM}`, { token }),
      await m.request(VERCEL, 'POST', `/v13/deployments?teamId=${TEAM}`, { token, body: {} }),
      await m.request(VERCEL, 'POST', LEGACY, { token, body: platform(10, 0, { scope: { type: 'owner', ownerId: 'team_other' } }) }),
      await m.request(VERCEL, 'POST', LEGACY, { token, body: platform(10, 0, { webhook: 'https://elsewhere.example' }) }),
    ];
    expect(refused.map((r) => r.status)).toEqual(refused.map(() => 403));
    expect(run.close().refused).toHaveLength(refused.length);
    expect(env.vendors.seen.every((s) => s.method === 'GET')).toBe(true);
  }, 30_000);

  it('looks up and queries the approved Vercel projects, and the whole team where a query names none', async () => {
    const { env, m } = await setup();
    const run = env.open('record');
    const token = run.env.VERCEL_TOKEN;
    const query = (projectIds?: string[]) => m.request(VERCEL, 'POST', CUSTOM, { token, body: custom(10, 0, { scope: { ownerId: TEAM, ...(projectIds ? { projectIds } : {}) } }) });
    expect((await query(['prj_1'])).status).toBe(200);
    expect((await query()).status).toBe(200);
    expect((await query(['prj_2'])).text).toContain('not an approved project');
    expect((await query(['prj_1', 'prj_2'])).status).toBe(403);

    env.vendors.answers.set('/v9/projects/billing', { body: { id: 'prj_2', name: 'billing', accountId: TEAM, env: [{ value: 'env-secret' }] } });
    const other = await m.request(VERCEL, 'GET', `/v9/projects/billing?teamId=${TEAM}`, { token });
    expect(other.status).toBe(502);
    expect(other.text).not.toContain('prj_2');
    expect(run.close().refused).toHaveLength(3);
  }, 30_000);

  it('refuses a request over the cap, however the requests arrive', async () => {
    const { env, m } = await setup();
    const limits = { ...grant().limits, maxRequestsPerRun: 3 };
    const run = env.open('record', { limits });
    const token = run.env.SUPABASE_ACCESS_TOKEN;
    const out = await Promise.all(Array.from({ length: 6 }, () => m.request(SUPABASE, 'POST', sqlPath(), { token, body: { query: SQL, read_only: true } })));
    expect(out.map((r) => r.status).sort()).toEqual([200, 200, 200, 403, 403, 403]);
    expect(env.vendors.seen).toHaveLength(3);
    expect(run.close().refused).toEqual(Array(3).fill(expect.stringContaining('over the 3 requests')));
  }, 30_000);

  it('spoils a run whose key the vendor refuses, and keeps redirects and echoed keys from the sandbox', async () => {
    const { env, m } = await setup();
    const queries: AutomationQuery[] = [{ kind: 'sql', project: PROJECT, text: SQL }];
    const run = env.open(queries);
    const token = run.env.SUPABASE_ACCESS_TOKEN;
    const ask = () => m.request(SUPABASE, 'POST', sqlPath(), { token, body: { query: SQL, read_only: true } });
    // A failure that is not a refusal is the script's to report, outside a test run.
    env.vendors.answers.set(sqlPath(), { status: 500, body: { message: 'boom' } });
    expect(await ask()).toMatchObject({ status: 500, body: { message: 'boom' } });
    env.vendors.answers.set(sqlPath(), { status: 401, body: { message: 'expired' } });
    expect((await ask()).status).toBe(401);
    env.vendors.answers.set(sqlPath(), { status: 307, body: {}, headers: { location: 'https://elsewhere.example' } });
    const moved = await ask();
    expect(moved.status).toBe(502);
    expect(moved.headers.location).toBeUndefined();
    env.vendors.answers.set(sqlPath(), { body: { echo: KEYS.SUPABASE_ACCESS_TOKEN } });
    const echoed = await ask();
    expect(echoed.status).toBe(502);
    expect(echoed.text).not.toContain(KEYS.SUPABASE_ACCESS_TOKEN);
    expect(run.close().refused).toEqual([expect.stringContaining('refused the key (401)'), expect.stringContaining('redirect'), expect.stringContaining('repeated the key')]);
  }, 30_000);

  it('refuses a placeholder that is closed, expired, for another vendor, or on another machine', async () => {
    const { env, m } = await setup();
    const other = await env.machine();
    const workspace = await env.machine({ repo: 'owner/repo' });
    const body = { query: SQL, read_only: true };
    const sql = (machine: typeof m, token: string | null) => machine.request(SUPABASE, 'POST', sqlPath(), { token, body });

    const run = env.open('record');
    const token = run.env.SUPABASE_ACCESS_TOKEN!;
    expect((await sql(workspace, token)).status).toBe(403);
    expect((await sql(m, token)).status).toBe(200);
    expect((await sql(other, token)).status).toBe(401);
    // A Supabase placeholder is nothing at Vercel.
    expect((await m.request(VERCEL, 'GET', '/v2/user', { token })).status).toBe(401);
    // A request with no key, from this run’s machine, counts against it.
    expect((await sql(m, null)).status).toBe(401);
    expect((await sql(m, KEYS.SUPABASE_ACCESS_TOKEN!)).status).toBe(401);
    env.clock.skew = 26 * 60_000;
    expect((await sql(m, token)).body.message).toContain('time is over');
    env.clock.skew = 0;
    const first = run.close();
    expect(first.refused.length).toBeGreaterThanOrEqual(5);
    expect((await sql(m, token)).status).toBe(401);
    // Closing again reports the same, and a late request changes nothing.
    expect(run.close()).toEqual(first);
  }, 30_000);

  it('counts a request with no run’s key against a run that has no machine yet', async () => {
    const { env, m } = await setup();
    const run = env.open('record');
    expect((await m.request(SUPABASE, 'GET', '/v1/projects', { token: 'sbp_something_else' })).status).toBe(401);
    expect(run.close().refused).toHaveLength(1);
    // Tied to its machine from the start, another machine’s stray request is not its own.
    const other = await env.machine();
    const bound = env.open('record', { id: 'auto-2' }, m.machineId);
    const rest = env.open('record', { id: 'auto-3' }, other.machineId);
    await m.request(SUPABASE, 'GET', '/v1/projects', { token: 'x' });
    expect(bound.close().refused).toHaveLength(1);
    expect(rest.close().refused).toEqual([]);
  }, 30_000);

  it('counts a key store that fails as a refusal, and cuts what is open when the run closes', async () => {
    const { env, m } = await setup();
    const run = env.open([{ kind: 'sql', project: PROJECT, text: SQL }]);
    const sql = () => m.request(SUPABASE, 'POST', sqlPath(), { token: run.env.SUPABASE_ACCESS_TOKEN, body: { query: SQL, read_only: true } });
    Object.defineProperty(env.keys, 'SUPABASE_ACCESS_TOKEN', { configurable: true, get: () => { throw new Error('vault'); } });
    expect((await sql()).status).toBe(403);
    Object.defineProperty(env.keys, 'SUPABASE_ACCESS_TOKEN', { configurable: true, writable: true, value: KEYS.SUPABASE_ACCESS_TOKEN });
    env.vendors.hold.add(sqlPath());
    const open = sql().then(() => 'answered', () => 'cut');
    await until(() => env.vendors.seen.length === 1, 5000, 'the vendor');
    expect(run.close().refused).toEqual([expect.stringContaining('no SUPABASE_ACCESS_TOKEN'), expect.stringContaining('still going when the run ended')]);
    expect(await open).not.toBe(undefined);
  }, 30_000);

  it('lists a request the script gave up on in a test run', async () => {
    const { env, m } = await setup();
    env.vendors.hold.add(sqlPath());
    /** Send a query, and drop it once the vendor has it. */
    const giveUp = async (run: ReturnType<AutomationEnv['open']>) => {
      const [sent, gone] = [env.vendors.seen.length, env.vendors.dropped.length];
      const client = new AbortController();
      const open = m.request(SUPABASE, 'POST', sqlPath(), { token: run.env.SUPABASE_ACCESS_TOKEN, body: { query: SQL, read_only: true }, signal: client.signal }).catch(() => null);
      await until(() => env.vendors.seen.length > sent, 5000, 'the vendor');
      client.abort();
      await open;
      await until(() => env.vendors.dropped.length > gone, 5000, 'the host to let go');
    };
    const test = env.open('record');
    await giveUp(test);
    expect(test.close().refused).toEqual([expect.stringContaining('gave up before the answer')]);
    // Later runs: the script's own exit code says what a dropped request did.
    const live = env.open([{ kind: 'sql', project: PROJECT, text: SQL }]);
    await giveUp(live);
    expect(live.close().refused).toEqual([]);
  }, 30_000);

  it('lists a path the router would not take as written, against its run', async () => {
    const { env, m } = await setup();
    const run = env.open('record');
    const token = run.env.SUPABASE_ACCESS_TOKEN;
    const config = `/v1/projects/${PROJECT}/config/auth`;
    const paths = [`/v1/x/../projects/${PROJECT}/config/auth`, `/v1/%2e%2e/v1/projects/${PROJECT}/config/auth`, `/v1\\projects\\${PROJECT}\\config\\auth`, '/v1/projects/{ref}/config/auth', `${config}#x`, `${config}?#x`, '/../../v1/audit', '/../api.vercel.com/v2/user'];
    const out = [];
    for (const path of paths) out.push(await m.request(SUPABASE, 'GET', path, { token }));
    expect(out.map((r) => r.status)).toEqual(paths.map(() => 404));
    expect(run.close().refused).toEqual(paths.map(() => expect.stringContaining('not in its plain form')));
    expect(env.vendors.seen).toEqual([]);
  }, 30_000);

  it('refuses a stored key that cannot be put in a header, in any run', async () => {
    const { env, m } = await setup();
    const run = env.open([{ kind: 'sql', project: PROJECT, text: SQL }]);
    for (const bad of [`${KEYS.SUPABASE_ACCESS_TOKEN}\n`, `${KEYS.SUPABASE_ACCESS_TOKEN} `, 'sbp_\u2019']) {
      env.keys.SUPABASE_ACCESS_TOKEN = bad;
      const out = await m.request(SUPABASE, 'POST', sqlPath(), { token: run.env.SUPABASE_ACCESS_TOKEN, body: { query: SQL, read_only: true } });
      expect(out.status).toBe(403);
      expect(out.text).not.toContain(KEYS.SUPABASE_ACCESS_TOKEN);
    }
    expect(env.vendors.seen).toEqual([]);
    const report = run.close();
    expect(report.refused).toEqual(Array(3).fill(expect.stringContaining('cannot be sent')));
    expect(report.queries).toEqual([]);
    expect(JSON.stringify(report)).not.toContain(KEYS.SUPABASE_ACCESS_TOKEN);
  }, 30_000);

  it('releases nothing without a stored key, or while the host is locked or holding', async () => {
    const { env, m } = await setup();
    const run = env.open('record');
    const sql = () => m.request(SUPABASE, 'POST', sqlPath(), { token: run.env.SUPABASE_ACCESS_TOKEN, body: { query: SQL, read_only: true } });
    delete env.keys.SUPABASE_ACCESS_TOKEN;
    expect((await sql()).body.message).toContain('no SUPABASE_ACCESS_TOKEN is stored');
    env.keys.SUPABASE_ACCESS_TOKEN = KEYS.SUPABASE_ACCESS_TOKEN!;
    env.stack.host.hold = true;
    expect((await sql()).status).toBe(503);
    env.stack.host.hold = false;
    env.stack.host.locked = true;
    expect((await sql()).status).toBe(403);
    env.stack.host.locked = false;
    expect(env.vendors.seen).toEqual([]);
    expect(run.close().refused).toHaveLength(3);
  }, 30_000);

  it('opens no run, and answers no route, on a host that does not list automations', async () => {
    const { env, m } = await setup({ listed: false });
    expect(() => env.open('record')).toThrow('does not run automations');
    const out = await m.request(SUPABASE, 'POST', sqlPath(), { token: `${PLACEHOLDER_PREFIX}made_up`, body: { query: SQL, read_only: true } });
    // As before this slice: an inject route that wants a launch bearer, with nothing behind it.
    expect(out).toMatchObject({ status: 401, body: { error: 'no live launch bearer for this machine' } });
  }, 30_000);

  it('opens no run it could not hold to its grant', async () => {
    const { env } = await setup();
    expect(AUTOMATION_KEY_NAMES).toEqual(['SUPABASE_ACCESS_TOKEN', 'VERCEL_TOKEN']);
    expect(() => env.open('record', { keyNames: ['OTHER_API_KEY'] })).toThrow('no rules for the key OTHER_API_KEY');
    expect(() => env.open('record', { limits: { maxRequestsPerRun: 0 } })).toThrow('approves no requests');
    expect(() => env.open('record', { variables: { VERCEL_TOKEN: 'a-real-one' } })).toThrow('not as a variable');
    // No limits for a vendor: its key opens nothing.
    const run = env.open('record', { limits: { maxRequestsPerRun: 5 } });
    const m = await env.machine();
    expect((await m.request(VERCEL, 'GET', '/v2/user', { token: run.env.VERCEL_TOKEN })).status).toBe(403);
    expect(() => openAutomationRun(env.stack.host, { bundle: bundle(grant()), queries: [] })).not.toThrow();
  }, 30_000);
});

describe('the automation machine’s certificate', () => {
  const run = (command: string, args: string[], env: Record<string, string>) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      execFile(command, args, { env, timeout: 20_000 }, (err, stdout, stderr) => resolve({ code: err ? 1 : 0, out: `${stdout}${stderr}` }));
    });
  const python = (() => {
    try {
      execFileSync('python3', ['-c', 'import ssl']);
      return true;
    } catch {
      return false;
    }
  })();

  it.skipIf(!python)('is accepted by Python through SSL_CERT_FILE, strictly checked', async () => {
    const { env, m } = await setup();
    const opened = env.open('record');
    const script = `
import json, os, socket, ssl, sys, urllib.request
real = socket.getaddrinfo
socket.getaddrinfo = lambda host, port, *a, **k: real('127.0.0.1', int(sys.argv[1]), *a, **k) if host == 'api.supabase.com' else real(host, port, *a, **k)
context = ssl.create_default_context()
context.verify_flags |= ssl.VERIFY_X509_STRICT
request = urllib.request.Request('https://api.supabase.com${sqlPath()}', data=json.dumps({'query': '${SQL}', 'read_only': True}).encode(), headers={'authorization': 'Bearer ' + os.environ['SUPABASE_ACCESS_TOKEN'], 'content-type': 'application/json'})
print(urllib.request.urlopen(request, context=context, timeout=10).read().decode())
`;
    const out = await run('python3', ['-I', '-c', script, String(m.egress.tlsPort)], { PATH: process.env.PATH ?? '', SUPABASE_ACCESS_TOKEN: opened.env.SUPABASE_ACCESS_TOKEN!, SSL_CERT_FILE: env.files.bundle });
    expect(out).toEqual({ code: 0, out: '{"ok":true}\n' });
    expect(opened.close().refused).toEqual([]);
  }, 30_000);

  it('is accepted by Node through NODE_EXTRA_CA_CERTS, and not without it', async () => {
    const { env, m } = await setup();
    const opened = env.open('record');
    const script = `
const req = require('node:https').request({ host: '127.0.0.1', port: Number(process.argv[1]), servername: 'api.vercel.com', path: '/v2/user', headers: { host: 'api.vercel.com', authorization: 'Bearer ' + process.env.VERCEL_TOKEN } }, (res) => { console.log(res.statusCode); res.resume(); });
req.on('error', (err) => { console.log(err.code); process.exitCode = 1; });
req.end();`;
    const node = (extra: Record<string, string>) => run(process.execPath, ['-e', script, String(m.egress.tlsPort)], { PATH: process.env.PATH ?? '', VERCEL_TOKEN: opened.env.VERCEL_TOKEN!, ...extra });
    expect(await node({ NODE_EXTRA_CA_CERTS: env.files.extra })).toEqual({ code: 0, out: '200\n' });
    expect((await node({})).code).toBe(1);
    opened.close();
  }, 30_000);

  it('changes nothing on a machine that is not an automation’s: the vendor hosts go straight out', async () => {
    env = await startAutomationEnv();
    const looked: string[] = [];
    const proxy = await startSniProxy({ listenHost: '127.0.0.1', tlsPort: 0, httpPort: 0, resolve: async (host) => (looked.push(host), []), router: null, machineToken: null });
    const req = https.request({ host: '127.0.0.1', port: proxy.tlsPort, servername: SUPABASE, agent: false });
    await new Promise<void>((r) => (req.on('error', () => r()), req.end()));
    expect(looked).toEqual([SUPABASE]);
    await proxy.close();
  }, 30_000);

  it('covers the vendor hosts alone; plain HTTP to them is refused', async () => {
    const { m } = await setup();
    expect(isVendorHost('API.Supabase.com.')).toBe(true);
    for (const name of ['supabase.com', 'abc.api.supabase.com', 'api.vercel.com.example', 'vercel.com']) expect(isVendorHost(name)).toBe(false);
    const http = await run(process.execPath, ['-e', `require('node:http').get({ host: '127.0.0.1', port: ${m.egress.httpPort}, headers: { host: 'api.supabase.com' } }, (r) => console.log(r.statusCode))`], {});
    expect(http.out).toBe('403\n');
    expect(m.refusedHere).toContain('a vendor with a key is reached by HTTPS only');
    // A name the CA may not vouch for gets no certificate from this proxy: it goes straight out, and here has no address.
    await expect(m.request('example.com', 'GET', '/')).rejects.toThrow();
  }, 30_000);
});
