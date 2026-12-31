import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { request as httpRequest, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AUTOMATIONS_FEATURE } from './automation/types.js';
import type { PushItem } from './client/client-flows.js';
import { lockCloud, pushSecrets, revokeSecret } from './client/client-flows.js';
import { sendMirrorCommand } from './client/mirror-client.js';
import { OLD_IMAGE } from './host/connection-inject.js';
import { noteConnections } from './workspace/connection-intercept.js';
import { pinnedRequest } from './workspace/host-link.js';
import { MACHINE_AUTH_SCHEME, ROUTES } from './workspace/wire.js';
import { canary, until } from './testing/cloud-stack.js';
import { startConnectionEnv, type ConnectionEnv } from './testing/connection-env.js';
import { mirrorMac } from './testing/mirror-mac.js';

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
      // Destroyed or moved by what the body says.
      ['vercel', 'PATCH', '/v1/installations/icfg_1', { status: 'uninstalled' }],
      ['vercel', 'PATCH', '/v1/installations/icfg_1/resources/store_1', { status: 'uninstalled' }],
      ['vercel', 'PUT', '/v1/installations/icfg_1/resources/store_1', { name: 'db', status: 'uninstalled' }],
      ['vercel', 'POST', '/v1/organizations/org_1/teams', { mode: 'link', teamId: 'team_1' }],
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
    expect((await m.request('vercel', 'GET', '/v2/user', { token: vercel })).status).toBe(401);
    expect(e.fake.requests).toHaveLength(1);
    // Its host stays carried: the workspace's own credential goes on, and still cannot delete.
    e.fake.route = () => ({});
    expect((await m.request('vercel', 'GET', '/v2/user', { token: 'own' })).status).toBe(200);
    expect((await m.request('vercel', 'DELETE', '/v9/projects/prj_1', { token: 'own' })).status).toBe(403);
    expect(e.fake.requests.map((r) => r.method)).toEqual(['GET', 'GET']);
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

describe('every name of the two APIs', () => {
  const aliases: ['vercel' | 'supabase', string, string][] = [
    ['vercel', 'vercel.com', '/api/v9/projects'],
    ['vercel', 'api.zeit.co', '/v9/projects'],
    ['vercel', 'api-iad1.vercel.com', '/v9/projects'],
    ['supabase', 'api.supabase.io', '/v1/projects'],
  ];

  it('goes through the host, under the same rules', async () => {
    const { env: e, m, vercel, supabase } = await setup();
    for (const [service, host, path] of aliases) {
      const shared = service === 'vercel' ? vercel : supabase;
      for (const token of [shared, 'own']) {
        expect((await m.request(service, 'GET', path, { host, token })).status, host).toBe(200);
        expect((await m.request(service, 'DELETE', `${path}/abc`, { host, token })).status, host).toBe(403);
      }
    }
    expect(e.fake.requests.map((r) => r.method)).toEqual(Array(aliases.length * 2).fill('GET'));
    expect(m.spliced).toEqual([]);
  });

  it('is not reached by plain HTTP', async () => {
    const { m } = await setup();
    for (const host of ['api.vercel.com', 'vercel.com', 'api.supabase.io']) {
      const status = await new Promise<number>((resolve, reject) => {
        const out = httpRequest({ host: '127.0.0.1', port: m.egress.httpPort, path: '/v9/projects', headers: { host }, agent: false }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
        out.on('error', reject);
        out.end();
      });
      expect(status, host).toBe(403);
    }
    expect(m.spliced).toEqual([]);
  });

  it('puts the token on nothing of vercel.com but its API', async () => {
    const { env: e, m, vercel } = await setup();
    expect((await m.request('vercel', 'GET', '/docs', { host: 'vercel.com', token: vercel })).status).toBe(403);
    expect((await m.request('vercel', 'GET', '/docs', { host: 'vercel.com', token: null })).status).toBe(200);
    expect(e.fake.requests.map((r) => r.headers.authorization)).toEqual([undefined]);
  });
});

describe('no raw copy beside the placeholder', () => {
  it('writes no env file while one of them holds a connected token', async () => {
    env = await startConnectionEnv();
    const e = env;
    const mirror = mirrorMac(() => e.mac, { repoSlug: () => 'owner/repo' });
    try {
      const app = mirror.project('app');
      const local = mirror.chat(app, { title: 'x', branchName: 'main' }).worktreePath;
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: local });
      writeFileSync(join(local, '.gitignore'), '.env\n');
      writeFileSync(join(local, '.env'), 'A=1\n');
      await mirror.pass();
      const { workspaceId } = mirror.sent.find((c) => c.cmd === 'env') as { workspaceId: string };
      // As a Mac that has not filtered it yet would leave it on the host.
      const hold = (files: Record<string, string>) =>
        sendMirrorCommand(e.mac, { cmd: 'env', workspaceId, left: [], files: Object.entries(files).map(([path, text]) => ({ path, data: Buffer.from(text).toString('base64'), ignored: true })) });
      const m = await e.machine({ project: app });
      await hold({ '.env': `X=${e.tokens.vercel}\n`, '.env.ok': 'B=1\n' });
      expect((await m.launch('a')).envFiles).toBeUndefined();
      expect(e.audits('launch-withheld').map((a) => a.data.reason)).toEqual(['an env file holds a connected token']);
      await hold({ '.env': 'A=2\n' });
      expect((await m.launch('b')).envFiles?.files.map((f) => f.path)).toEqual(['.env']);
    } finally {
      mirror.close();
    }
  });

  it('keeps withholding a token that another replaced', async () => {
    const first = `made-up-vercel-${canary()}`;
    const items: PushItem[] = [
      { id: 'connector:vercel', project: '', name: 'VERCEL_TOKEN', kind: 'connector', version: 1, value: first, cloudOnly: false },
      { id: 'env:/repo/a:OLD_COPY', project: '/repo/a', name: 'OLD_COPY', kind: 'env', version: 1, value: `Bearer ${first}`, cloudOnly: true, cloudOnlyConfirmed: true },
    ];
    const { env: e, m, launch } = await setup({ items });
    expect(launch.env.OLD_COPY).toBeUndefined();
    // The old one is still good at the vendor.
    const pushed = await pushSecrets(e.mac, [{ id: 'connector:vercel', project: '', name: 'VERCEL_TOKEN', kind: 'connector', version: 2, value: `made-up-vercel-${canary()}`, cloudOnly: false }]);
    expect(pushed.stored).toEqual(['connector:vercel']);
    const next = await m.launch('d');
    expect(next.env.VERCEL_TOKEN).toBeDefined();
    expect(next.env.OLD_COPY).toBeUndefined();
  });
});

describe('who gets the connections', () => {
  it('nothing changes on a host that does not list them, even when it cannot be reached', async () => {
    const { env: e, m, launch } = await setup({ lists: [AUTOMATIONS_FEATURE] });
    expect(launch.connections).toBeUndefined();
    expect(launch.env.VERCEL_TOKEN).toBeUndefined();
    expect(launch.env.SUPABASE_ACCESS_TOKEN).toBeUndefined();
    expect(existsSync(m.flag)).toBe(false);
    for (const gone of [false, true]) {
      if (gone) await e.stack.host.router.close();
      m.spliced.length = 0;
      // Looked up and spliced by the proxy itself (the lookup answers nothing here), never asked of the host.
      for (const host of ['api.vercel.com', 'vercel.com', 'api.supabase.com']) await expect(m.request('vercel', 'GET', '/v2/user', { host, token: 'own' })).rejects.toThrow();
      expect(m.spliced).toEqual(['api.vercel.com', 'vercel.com', 'api.supabase.com']);
    }
    expect(e.fake.requests).toEqual([]);
  });

  it('once listed, nothing goes around a host that cannot be reached', async () => {
    const { env: e, m, vercel } = await setup();
    await e.stack.host.router.close();
    expect((await m.request('vercel', 'GET', '/v2/user', { token: vercel })).status).toBe(502);
    expect(m.spliced).toEqual([]);
  });

  it('a workspace with nothing shared keeps its own credential, and still cannot delete', async () => {
    env = await startConnectionEnv({ items: [{ id: 'env:/repo/a:OTHER', project: '/repo/a', name: 'OTHER', kind: 'env', version: 1, value: 'x', cloudOnly: true, cloudOnlyConfirmed: true }] });
    const m = await env.machine();
    expect((await m.launch()).connections).toBeUndefined();
    expect((await m.request('vercel', 'GET', '/v2/user', { token: 'own' })).status).toBe(200);
    expect((await m.request('vercel', 'DELETE', '/v9/projects/prj_1', { token: 'own' })).status).toBe(403);
    expect((await m.request('supabase', 'DELETE', '/v1/projects/abcdefghijklmnopqrst', { token: 'own' })).status).toBe(403);
    expect(env.fake.requests.map((r) => [r.method, r.headers.authorization])).toEqual([['GET', 'Bearer own']]);
  });

  it('an orchestration chat’s machine gets no placeholder, and the same rules', async () => {
    env = await startConnectionEnv();
    const m = await env.machine({ kind: 'orchestration' });
    const launch = await m.launch();
    expect(launch.env.VERCEL_TOKEN).toBeUndefined();
    expect((await m.request('vercel', 'DELETE', '/v9/projects/prj_1', { token: 'own' })).status).toBe(403);
    expect(m.spliced).toEqual([]);
    expect(env.fake.requests).toEqual([]);
  });

  it('refuses the launch of an image that cannot send the two vendors here', async () => {
    const { env: e, m } = await setup();
    const res = await pinnedRequest(e.workspaces.target, {
      method: 'POST',
      path: ROUTES.launchEnv,
      headers: { authorization: `${MACHINE_AUTH_SCHEME} ${m.machine.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: m.workspaceId, chatId: 'old', harness: 'command' }),
    });
    expect(res.status).not.toBe(200);
    expect(res.body.toString('utf8')).toContain(OLD_IMAGE);
  });

  it('a workspace told the host no longer lists them sends straight out again', async () => {
    const { m } = await setup();
    noteConnections(m.flag, false);
    await expect(m.request('vercel', 'GET', '/v2/user', { token: 'own' })).rejects.toThrow();
    expect(m.spliced).toEqual(['api.vercel.com']);
  });
});
