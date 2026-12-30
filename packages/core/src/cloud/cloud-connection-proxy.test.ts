import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTOMATIONS_FEATURE } from './automation/types.js';
import type { PushItem } from './client/client-flows.js';
import { lockCloud, revokeSecret } from './client/client-flows.js';
import { fetchConnections } from './workspace/host-link.js';
import { canary, until } from './testing/cloud-stack.js';
import { startConnectionEnv, type ConnectionEnv } from './testing/connection-env.js';

/**
 * S2 of sharing the connected Vercel and Supabase tokens
 * (docs/system/self-hosted-cloud.md §28): a workspace's HTTPS through its
 * egress proxy and the cloud host to fake vendors. Every token is made up.
 */

let env: ConnectionEnv | undefined;
afterEach(async () => {
  await env?.close();
  env = undefined;
});

async function setup(opts: Parameters<typeof startConnectionEnv>[0] = {}) {
  env = await startConnectionEnv(opts);
  const m = await env.machine();
  const launch = await m.launch();
  return { env, m, launch, vercel: launch.env.VERCEL_TOKEN!, supabase: launch.env.SUPABASE_ACCESS_TOKEN! };
}

/** A header value, a launch answer and an audit log that must not hold either token. */
const holdsNone = (e: ConnectionEnv, value: unknown) => {
  const text = JSON.stringify(value);
  expect(text).not.toContain(e.tokens.vercel);
  expect(text).not.toContain(e.tokens.supabase);
};

describe('a connected account in a cloud workspace', () => {
  it('gives the launch placeholders and puts the token on at the host', async () => {
    const { env: e, m, launch, vercel, supabase } = await setup();
    expect(launch.connections?.sort()).toEqual(['SUPABASE_ACCESS_TOKEN', 'VERCEL_TOKEN']);
    expect(vercel).toMatch(/^sbx_secret_c0[0-9a-f]{48}$/);
    // The Supabase CLI takes only this shape.
    expect(supabase).toMatch(/^sbp_[0-9a-f]{40}$/);
    holdsNone(e, launch);

    const listed = await m.request('vercel', 'GET', '/v9/projects?limit=2&teamId=team_1', { token: vercel });
    expect(listed).toMatchObject({ status: 200, body: { ok: true } });
    const made = await m.request('supabase', 'POST', '/v1/projects/abc/secrets', { token: supabase, body: [{ name: 'A', value: 'b' }] });
    expect(made.status).toBe(200);
    expect(e.fake.requests.map((r) => [r.vendor, r.method, r.url, r.headers.authorization, r.headers.host?.startsWith('127.0.0.1')])).toEqual([
      ['vercel', 'GET', '/v9/projects?limit=2&teamId=team_1', `Bearer ${e.tokens.vercel}`, true],
      ['supabase', 'POST', '/v1/projects/abc/secrets', `Bearer ${e.tokens.supabase}`, true],
    ]);
    expect(e.fake.requests[0]!.headers['accept-encoding']).toBe('identity');
    expect(e.fake.requests[0]!.headers['x-sideboard-machine']).toBeUndefined();
    expect(e.fake.requests[1]!.body).toBe(JSON.stringify([{ name: 'A', value: 'b' }]));

    // Every call that left is logged: the method and path, never the query or a body.
    expect(e.audits('connection-call').map((a) => [a.data.call, a.data.status, a.data.shared])).toEqual([
      ['GET api.vercel.com/v9/projects', 200, true],
      ['POST api.supabase.com/v1/projects/abc/secrets', 200, true],
    ]);
    holdsNone(e, e.stack.host.store.audit());
  });

  it('refuses what destroys a project or hands over a token, and sends none of it', async () => {
    const { env: e, m, vercel, supabase } = await setup();
    const calls: ['vercel' | 'supabase', string, string, unknown?][] = [
      ['vercel', 'DELETE', '/v9/projects/prj_1'],
      ['vercel', 'DELETE', '/v1/teams/team_1'],
      ['vercel', 'POST', '/v11/projects', { name: 'x', expiration: { in: 1 } }],
      ['vercel', 'POST', '/v3/user/tokens', { name: 'mine' }],
      ['supabase', 'DELETE', '/v1/projects/abcdefghijklmnopqrst'],
      ['supabase', 'POST', '/v1/projects/abcdefghijklmnopqrst/cli/login-role', { read_only: false }],
    ];
    for (const [service, method, path, body] of calls) {
      for (const token of [service === 'vercel' ? vercel : supabase, 'the-sandboxes-own-token']) {
        // With its own credential the sandbox may mint what it likes, but still may not delete.
        if (token === 'the-sandboxes-own-token' && /tokens|login-role/.test(path)) continue;
        const out = await m.request(service, method, path, { token, body });
        expect(out.status, `${method} ${path}`).toBe(403);
        expect(out.body.error.code).toBe('sideboard_refused');
      }
    }
    expect(e.fake.requests).toEqual([]);
    expect(e.audits('connection-refused').length).toBeGreaterThan(0);
  });

  it('carries the sandbox’s own credential unchanged', async () => {
    const { env: e, m } = await setup();
    await m.request('vercel', 'GET', '/v2/user', { token: 'the-sandboxes-own-token' });
    await m.request('vercel', 'GET', '/v2/user', { headers: { authorization: 'Basic abc' } });
    await m.request('supabase', 'GET', '/v1/projects', { token: null });
    expect(e.fake.requests.map((r) => r.headers.authorization)).toEqual(['Bearer the-sandboxes-own-token', 'Basic abc', undefined]);
  });

  it('refuses a placeholder that is not this launch’s, this machine’s or this vendor’s', async () => {
    const { env: e, m, launch, vercel, supabase } = await setup();
    const other = await e.machine({ project: '/repo/b' });
    const theirs = (await other.launch()).env.VERCEL_TOKEN!;
    expect((await m.request('vercel', 'GET', '/v2/user', { token: theirs })).status).toBe(401);
    expect((await m.request('supabase', 'GET', '/v1/projects', { token: vercel })).status).toBe(401);
    expect((await m.request('vercel', 'GET', '/v2/user', { token: supabase })).status).toBe(401);
    expect((await m.request('vercel', 'GET', '/v2/user', { headers: { authorization: `Basic ${vercel}` } })).status).toBe(401);
    launch.end();
    expect((await m.request('vercel', 'GET', '/v2/user', { token: vercel })).status).toBe(401);
    expect(e.fake.requests).toEqual([]);
  });

  it('gives a redirect back and follows none', async () => {
    const { env: e, m, vercel } = await setup();
    e.fake.route = () => ({ status: 302, headers: { location: 'https://elsewhere.example/x', 'set-cookie': 'a=b' } });
    const out = await m.request('vercel', 'GET', '/v2/user', { token: vercel });
    expect(out.status).toBe(302);
    expect(out.headers.location).toBe('https://elsewhere.example/x');
    expect(out.headers['set-cookie']).toBeUndefined();
    expect(e.fake.requests).toHaveLength(1);
  });

  it('never lets an answer carry the token back', async () => {
    const { env: e, m, vercel } = await setup();
    const token = e.tokens.vercel;
    const get = (path: string) => m.request('vercel', 'GET', path, { token: vercel });
    e.fake.route = () => ({ body: { echoed: `Bearer ${token}` } });
    const body = await get('/v2/echo');
    expect(body.status).toBe(502);
    holdsNone(e, body);
    e.fake.route = () => ({ headers: { 'x-echo': token } });
    const header = await get('/v2/echo');
    expect(header.status).toBe(502);
    holdsNone(e, header.headers);
    e.fake.route = () => ({ headers: { 'content-encoding': 'gzip' }, body: 'anything' });
    expect((await get('/v2/echo')).status).toBe(502);

    // Split across two chunks: cut before the token is whole.
    e.fake.route = (_req, res: ServerResponse) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write(`before ${token.slice(0, 20)}`);
      setTimeout(() => res.end(`${token.slice(20)} after`), 50);
      return 'taken';
    };
    const split = await get('/v2/echo').then(
      (out) => out.text,
      (err: Error) => err.message,
    );
    holdsNone(e, split);
  });

  it('takes the project’s token out of an env pull', async () => {
    const { env: e, m, vercel } = await setup();
    e.fake.route = () => ({ headers: { etag: 'w1' }, body: { env: { A: '1', VERCEL_OIDC_TOKEN: 'made-up-oidc' }, buildEnv: { VERCEL_OIDC_TOKEN: 'made-up-oidc' } } });
    const out = await m.request('vercel', 'GET', '/v3/env/pull/prj_1/development', { token: vercel, headers: { 'if-none-match': 'w1' } });
    expect(out).toMatchObject({ status: 200, body: { env: { A: '1' }, buildEnv: {} } });
    expect(out.text).not.toContain('made-up-oidc');
    expect(e.fake.requests[0]!.headers['if-none-match']).toBeUndefined();
    // One that cannot be read is not passed on.
    e.fake.route = () => ({ body: 'VERCEL_OIDC_TOKEN=made-up-oidc' });
    const odd = await m.request('vercel', 'GET', '/v3/env/pull/prj_1/development', { token: vercel });
    expect(odd.status).toBe(502);
    expect(odd.text).not.toContain('made-up-oidc');
  });

  it('streams both ways', async () => {
    const { env: e, m, vercel } = await setup();
    const big = randomBytes(3 * 1024 * 1024).toString('base64');
    e.fake.route = (req) => ({ body: req.body });
    const out = await m.request('vercel', 'POST', '/v2/files', { token: vercel, body: { big } });
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ big });

    // A followed log: the first line arrives while the vendor's answer is still open.
    let finish = () => {};
    e.fake.route = (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/stream+json' });
      res.write('{"line":1}\n');
      finish = () => res.end('{"line":2}\n');
      return 'taken';
    };
    const follow = m.request('vercel', 'GET', '/v1/logs', { token: vercel });
    await until(() => e.fake.requests.length === 2, 5000, 'the log is open');
    finish();
    expect((await follow).text).toBe('{"line":1}\n{"line":2}\n');
  });

  it('looks a branch up before deleting it', async () => {
    const { env: e, m, supabase } = await setup();
    const MINE = 'mainprojectxxxxxxxxx';
    const BRANCH = 'branchrefxxxxxxxxxxx';
    e.fake.route = (req) => {
      if (req.url === '/v1/projects') return { body: [{ id: MINE, ref: MINE }] };
      if (req.url.startsWith('/v1/branches/') && req.method === 'GET') return { body: { ref: req.url.endsWith(MINE) ? MINE : BRANCH, db_pass: 'x' } };
      return {};
    };
    const gone = await m.request('supabase', 'DELETE', `/v1/branches/${BRANCH}`, { token: supabase });
    expect(gone.status).toBe(200);
    expect(gone.text).not.toContain('db_pass');
    const main = await m.request('supabase', 'DELETE', `/v1/branches/${MINE}`, { token: supabase });
    expect(main.status).toBe(403);
    expect(e.fake.requests.filter((r) => r.method === 'DELETE').map((r) => r.url)).toEqual([`/v1/branches/${BRANCH}`]);
  });
});

describe('when the sharing ends', () => {
  /** An answer the vendor never finishes, and how the client saw it end. */
  async function open(m: Awaited<ReturnType<typeof setup>>['m'], e: ConnectionEnv, token: string) {
    e.fake.route = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.write('line\n');
      return 'taken';
    };
    let ended = '';
    void m.request('vercel', 'GET', '/v1/logs', { token }).then(
      () => (ended = 'ended'),
      () => (ended = 'cut'),
    );
    await until(() => e.fake.requests.length === 1, 5000, 'open');
    return () => ended;
  }

  it('a revoke cuts what is open and stops the next request and launch', async () => {
    const vercelCopy = { id: 'env:/repo/a:COPIED', project: '/repo/a', name: 'COPIED', kind: 'env' as const, version: 1, cloudOnly: true, cloudOnlyConfirmed: true };
    const made = `made-up-vercel-${canary()}`;
    const items: PushItem[] = [
      { id: 'connector:vercel', project: '', name: 'VERCEL_TOKEN', kind: 'connector', version: 1, value: made, cloudOnly: false },
      { ...vercelCopy, value: `prefix ${made}` },
    ];
    const { env: e, m, launch, vercel } = await setup({ items });
    // A copy of the token under another name is not released beside it.
    expect(launch.env.COPIED).toBeUndefined();
    const ended = await open(m, e, vercel);
    await revokeSecret(e.mac, 'connector:vercel', 1);
    await until(() => ended() === 'cut', 5000, 'cut');
    // Its host is no longer carried, so nothing reaches Vercel through the cloud host.
    await expect(m.request('vercel', 'GET', '/v2/user', { token: vercel })).rejects.toThrow();
    expect(e.fake.requests).toHaveLength(1);
    const next = await m.launch('d');
    expect(next.env.VERCEL_TOKEN).toBeUndefined();
    // Nor once the connection is gone.
    expect(next.env.COPIED).toBeUndefined();
  });

  it('Lock ends it', async () => {
    const { env: e, m, vercel } = await setup();
    const ended = await open(m, e, vercel);
    await lockCloud(e.mac);
    await until(() => ended() === 'cut', 5000, 'cut');
    const after = await m.request('vercel', 'GET', '/v2/user', { token: vercel }).then(
      (out) => out.status,
      () => 0,
    );
    expect(after).not.toBe(200);
    expect(e.fake.requests).toHaveLength(1);
  });
});

describe('who gets the connections', () => {
  it('nobody on a host that does not list them', async () => {
    const { env: e, m, launch } = await setup({ lists: [AUTOMATIONS_FEATURE] });
    expect(launch.connections).toBeUndefined();
    expect(launch.env.VERCEL_TOKEN).toBeUndefined();
    expect(launch.env.SUPABASE_ACCESS_TOKEN).toBeUndefined();
    expect(await fetchConnections(e.workspaces.target, m.machine.token)).toEqual([]);
    await expect(m.request('vercel', 'GET', '/v2/user', { token: 'x' })).rejects.toThrow();
    expect(e.fake.requests).toEqual([]);
  });

  it('not an orchestration chat’s machine, whose egress stays as it was', async () => {
    env = await startConnectionEnv();
    const m = await env.machine({ kind: 'orchestration' });
    // Only an image that says it knows the kind gets a launch.
    m.machine.start();
    await until(() => env!.stack.host.router.control(m.machine.machineId) !== null, 5000, 'connected');
    await new Promise((r) => setTimeout(r, 200));
    const launch = await m.launch();
    expect(launch.env.VERCEL_TOKEN).toBeUndefined();
    expect(await fetchConnections(env.workspaces.target, m.machine.token)).toEqual([]);
  });

  it('a workspace is told the two vendor hosts', async () => {
    const { env: e, m } = await setup();
    expect((await fetchConnections(e.workspaces.target, m.machine.token)).sort()).toEqual(['api.supabase.com', 'api.vercel.com']);
    await expect(fetchConnections(e.workspaces.target, 'not-a-machine-token')).rejects.toThrow();
  });
});
