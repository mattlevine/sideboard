import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NetworkRule, Sprite, SpriteServiceInfo, TokenSpec } from '../sprites/sprites-api.js';
import { FakeSprites, FakeSpritesError, type FakeConnection } from './fake-sprites.js';
import { connectionOrThrow, createConnection, usageRows, viewConnection } from './fake-sprites-gateway.js';

/**
 * The fake Sprites platform (fake-sprites.ts) over HTTP, in the real API's
 * shapes as the phase 0 spikes saw them (docs/system/self-hosted-cloud.md §21):
 * snake_case records, NDJSON for exec, fork, stop and checkpoint, `{error}`
 * bodies as a string or as `{code, message}`. So the production client
 * (sprites-http.ts) is what the checks run.
 */

function record(s: Sprite): Record<string, unknown> {
  return {
    name: s.name,
    status: s.status,
    labels: s.labels,
    config: { auto_idle: s.config.autoIdle ?? true, image_url: s.config.imageUrl ?? null, ...(s.config.maxRamGb !== undefined ? { max_ram_gb: s.config.maxRamGb } : {}), ...(s.config.maxCpus !== undefined ? { max_cpus: s.config.maxCpus } : {}) },
    spend_limit: { amount_cents: s.spendLimitCents, reached: false },
    url_settings: { auth: s.url.auth, private_access: s.url.privateAccess },
    ...(s.publicUrl ? { url: s.publicUrl } : {}),
    created_at_ms: s.createdAt,
    last_start: s.lastStartAt === null ? null : { at_ms: s.lastStartAt },
    last_running_at: s.lastRunningAt === null ? null : new Date(s.lastRunningAt).toISOString(),
  };
}

function specFrom(body: Record<string, unknown>): TokenSpec {
  return {
    description: String(body.description ?? ''),
    ttl: Number(body.ttl),
    namePrefix: typeof body.name_prefix === 'string' ? body.name_prefix : undefined,
    sprites: (body.sprites as TokenSpec['sprites']) ?? undefined,
    maxSprites: typeof body.max_sprites === 'number' ? body.max_sprites : undefined,
    privileges: (body.privileges as TokenSpec['privileges']) ?? undefined,
  };
}

type Out = { status: number; json?: unknown; ndjson?: unknown[]; stream?: (res: http.ServerResponse) => void };

async function route(fake: FakeSprites, method: string, path: string, query: URLSearchParams, bearer: string | undefined, body: Buffer, flyV1?: string): Promise<Out> {
  // `sprite org auth`'s mint: a Fly login (`Authorization: FlyV1 …`) makes an org (root) token (§21.18).
  const org = /^\/v1\/organizations\/([^/]+)\/tokens$/.exec(path);
  if (org && method === 'POST') {
    if (!flyV1 || flyV1 !== fake.flyLogin) return { status: 401, json: { error: 'missing or invalid authorization header - expected FlyV1' } };
    return { status: 201, json: { token: fake.orgToken(String((JSON.parse(body.toString('utf8') || '{}') as { description?: string }).description ?? 'Sprite SDK Token')) } };
  }
  const t = fake.auth(bearer);
  const json = (): Record<string, unknown> => (body.length ? (JSON.parse(body.toString('utf8')) as Record<string, unknown>) : {});
  const p = path.split('/').filter(Boolean).map(decodeURIComponent); // ['v1', 'sprites', name, ...]
  if (p[0] !== 'v1') return { status: 404, json: { error: 'not found' } };
  if (p[1] === 'tokens') {
    if (method === 'POST' && p.length === 2) return { status: 201, json: (({ id, token, expiresAt }) => ({ id, token, expires_at: expiresAt }))(fake.mint(t, specFrom(json()))) };
    if (method === 'GET' && p.length === 2) {
      return { status: 200, json: { tokens: fake.listTokens(t).map((x) => ({ id: x.id, description: x.description, inserted_at: x.createdAt, last_used_at: x.lastUsedAt, revoked_at_ms: x.revoked ? 1 : null })) } };
    }
    if (method === 'DELETE' && p.length === 3) return (fake.revoke(t, p[2]), { status: 204 });
  }
  if (p[1] === 'usage' && method === 'GET') return { status: 200, json: { usage: usageRows(fake, bearer, query) } };
  if (p[1] === 'oauth' && p[2] === 'connections') {
    fake.orgOnly(t); // measured: a restricted token gets 403 on list, create and delete
    if (method === 'GET' && p.length === 3) return { status: 200, json: { connections: [...fake.connections.values()].map((c) => connectionJson(viewConnection(c))) } };
    if (method === 'POST' && p[3] === 'custom_api') {
      const b = json() as Record<string, unknown>;
      const policy = (b.access_policy ?? {}) as Record<string, unknown>;
      const c = createConnection(fake, {
        name: String(b.name ?? ''),
        baseApiUrl: String(b.base_api_url ?? ''),
        credential: String(b.access_token ?? ''),
        auth: b.auth_method === 'custom_header' ? { method: 'custom_header', header: String(b.auth_custom_header_name ?? 'X-Api-Key') } : { method: 'header', prefix: String(b.auth_header_prefix ?? 'Bearer') },
        accessPolicy: policyOf(policy),
      });
      return { status: 201, json: { connection: connectionJson(c) } };
    }
    if (method === 'PUT' && p[3] === 'custom_api' && p[4]) {
      // Measured: this, not the generic PUT, replaces a custom API key; it too needs `access_policy`.
      const c = connectionOrThrow(fake, p[4]);
      const b = json() as { access_token?: string; access_policy?: Record<string, unknown> };
      if (!b.access_policy) return { status: 400, json: { error: "missing 'access_policy' in request body" } };
      c.accessPolicy = policyOf(b.access_policy);
      if (typeof b.access_token === 'string') c.credential = b.access_token;
      return { status: 200, json: { connection: connectionJson(viewConnection(c)) } };
    }
    const c = p[3] ? connectionOrThrow(fake, p[3]) : null;
    if (c && method === 'DELETE') return (fake.connections.delete(c.id), { status: 204 });
    if (c && method === 'PUT') {
      // Measured: the body must carry `access_policy`, which replaces the old one; a token here is ignored (200, old key kept).
      const b = json() as { access_policy?: Record<string, unknown> };
      if (!b.access_policy) return { status: 400, json: { error: { code: 'missing_access_policy_in_request_body', message: "missing 'access_policy' in request body" } } };
      c.accessPolicy = policyOf(b.access_policy);
      return { status: 200, json: { connection: connectionJson(viewConnection(c)) } };
    }
  }
  if (p[1] === 'service-grants') {
    if (method === 'GET' && p.length === 2) return { status: 200, json: { data: fake.plane.listGrants(t).map((g) => ({ id: g.id, service_name: g.service, source: { labels_all: g.sourceLabels }, target: { labels_all: g.targetLabels }, description: g.description ?? null, scope: 'org' })) } };
    if (method === 'POST' && p.length === 2) {
      const b = json() as { id?: string; service_name?: string; source?: { labels_all?: string[] }; target?: { labels_all?: string[] }; description?: string };
      const g = fake.plane.createGrant(t, { id: b.id, service: b.service_name, sourceLabels: b.source?.labels_all, targetLabels: b.target?.labels_all, description: b.description });
      return { status: 200, json: { id: g.id, service_name: g.service, scope: 'org', type: 'service_grant' } };
    }
    if (method === 'DELETE' && p.length === 4) return (fake.plane.deleteGrant(t, p[2]!, p[3]!), { status: 200, json: null });
  }
  if (p[1] !== 'sprites') return { status: 404, json: { error: 'not found' } };
  const name = p[2];
  const sub = p.slice(3).join('/');
  if (!name) {
    if (method === 'GET') return { status: 200, json: { data: fake.list(t).map(record) } };
    if (method === 'POST') {
      const b = json() as { name: string; labels?: string[]; config?: RawConfig };
      const config = b.config ? configFrom(b.config) : undefined;
      return { status: 201, json: record(fake.create(t, { name: b.name, labels: b.labels, config: config && Object.keys(config).length > 0 ? config : undefined })) };
    }
  }
  if (sub === '' && method === 'GET') return (fake.check(t, 'read', name), { status: 200, json: record(fake.view(fake.get(name))) });
  if (sub === '' && method === 'DELETE') return (fake.destroy(t, name), { status: 204 });
  if (sub === '' && method === 'PUT') {
    const b = json() as { labels?: string[]; config?: RawConfig; spend_limit?: { amount_cents: number } | null; url_settings?: { auth?: string; private_access?: string; services?: Record<string, { auth?: string }> } };
    return { status: 200, json: record(fake.update(t, name, { labels: b.labels, config: b.config ? configFrom(b.config) : undefined, spend_limit: b.spend_limit, url_settings: b.url_settings })) };
  }
  // Services (§21.24): the map, one definition with its env, create or replace, restart, delete. As measured on
  // 2026-12-27, only one service's own record carries `runtime`; the list's entries do not.
  const serviceJson = (x: SpriteServiceInfo) => {
    const def = fake.plane.serviceDef(name!, x.name);
    return { endpoint: x.endpoint, description: x.description ?? null, process: def ? { argv: def.argv, env: def.env ?? null } : null };
  };
  if (sub === 'services' && method === 'GET') {
    const list = fake.plane.listServices(t, name);
    return { status: 200, json: { data: Object.fromEntries(list.map((x) => [x.name, serviceJson(x)])) } };
  }
  if (p[3] === 'services' && p[4] && p.length === 5 && method === 'GET') {
    const x = fake.plane.listServices(t, name).find((s) => s.name === p[4]);
    if (!x) return { status: 404, json: { error: 'service not found' } };
    return { status: 200, json: { data: { ...serviceJson(x), runtime: { running: x.running, status: x.running ? 'running' : 'stopped' } } } };
  }
  if (p[3] === 'services' && p[4] && p.length === 5 && method === 'PUT') {
    const b = json() as { process?: { argv?: string[]; env?: Record<string, string> }; endpoint?: { port: number; protocol: 'tcp' | 'http' }; needs?: string[]; description?: string };
    fake.plane.putService(t, name, p[4], { argv: b.process?.argv ?? [], ...(b.process?.env ? { env: b.process.env } : {}), ...(b.endpoint ? { endpoint: b.endpoint } : {}), ...(b.needs ? { needs: b.needs } : {}), ...(b.description ? { description: b.description } : {}) });
    return { status: 200, json: { data: {} } };
  }
  if (p[3] === 'services' && p[4] && p[5] === 'restart' && method === 'POST') return (fake.plane.restartService(t, name, p[4]), { status: 200, json: null });
  if (p[3] === 'services' && p[4] && p.length === 5 && method === 'DELETE') return (fake.plane.deleteService(t, name, p[4]), { status: 204 });
  if (sub === 'fork' && method === 'POST') {
    const b = json() as { id?: string; new_sprite_name?: string };
    if (!b.id) return { status: 400, json: { error: { code: 'missing_checkpoint_id', message: 'Missing checkpoint id: pass the checkpoint as "id".' } } };
    const s = fake.fork(t, name, b.id, String(b.new_sprite_name ?? ''));
    return { status: 200, ndjson: [{ type: 'info', data: 'forking' }, { type: 'fork', sprite: record(s), sprite_name: s.name }] };
  }
  if (sub === 'changefeed' && method === 'GET') {
    fake.check(t, 'read', name);
    fake.get(name);
    return {
      status: 200,
      stream: (res) => {
        res.writeHead(200, { 'content-type': 'application/x-ndjson' });
        res.write(`${JSON.stringify({ type: 'changefeed_status', status: 'following', sprite: `default/${name}` })}\n`);
        const stop = fake.watch(name, (sp) => res.write(`${JSON.stringify({ type: 'sprite', sprite: record(sp) })}\n`));
        res.on('close', stop);
      },
    };
  }
  if (sub === 'start' && method === 'POST') return (fake.check(t, 'start', name), fake.wake(fake.get(name)), { status: 200, json: record(fake.view(fake.get(name))) });
  if (sub === 'stop' && method === 'POST') {
    fake.check(t, 'stop', name);
    const b = json() as { cold?: boolean; mode?: string };
    fake.stopNow(fake.get(name), b.mode === 'suspend' ? 'suspend' : b.cold ? 'cold' : 'warm');
    return { status: 200, ndjson: [{ type: 'sprite_status', status: 'stopping' }, { type: 'sprite_stopped', mode: b.cold ? 'cold' : 'warm', name }] };
  }
  if (sub === 'keep-awake' && method === 'POST') {
    const r = fake.keepAwake(t, name, Number((json() as { duration_ms?: number }).duration_ms ?? 0));
    return { status: 200, json: { keep_awake_until_ms: r.until, auto_idle: true, idle_timeout_ms: 30_000 } };
  }
  if (sub === 'keep-awake' && method === 'DELETE') return (fake.check(t, 'start', name), (fake.get(name).keepAwakeUntil = 0), { status: 204 });
  if (sub === 'exec' && method === 'POST') {
    const b = json() as { argv?: string[]; user?: string; timeout_ms?: number };
    // The documented cap (read 2026-12-28): a longer limit is refused, not shortened.
    if ((b.timeout_ms ?? 0) > 600_000) return { status: 400, json: { error: { code: 'timeout_ms_too_large', message: 'timeout_ms is at most 600000' } } };
    const r = fake.exec(t, name, b.argv ?? [], b.user ?? 'sprite');
    if (fake.execLatencyMs) await new Promise((res) => setTimeout(res, fake.execLatencyMs));
    return { status: 200, ndjson: [{ accepted: 'exec', argv: b.argv }, { type: 'exec', exit_status: r.exitCode, stdout: r.stdout, stderr: r.stderr }] };
  }
  if (sub === 'fs/write' && method === 'PUT') return (fake.writeFile(t, name, query.get('path') ?? '', body.toString('utf8')), { status: 200, json: { ok: true } });
  if (sub === 'policy/network' && method === 'GET') return (fake.check(t, 'read', name), { status: 200, json: { rules: fake.get(name).policy } });
  if (sub === 'policy/network' && method === 'POST') return (fake.setPolicy(t, name, ((json() as { rules?: NetworkRule[] }).rules ?? []) as NetworkRule[]), { status: 204 });
  if (sub === 'checkpoints' && method === 'GET') {
    fake.check(t, 'read', name);
    return { status: 200, json: fake.get(name).checkpoints.map((c) => ({ id: c.id, create_time: new Date(c.createdAt).toISOString(), comment: c.comment ?? null, is_auto: false })) };
  }
  if (sub === 'checkpoint' && method === 'POST') {
    const cp = fake.checkpoint(t, name, (json() as { comment?: string }).comment);
    return { status: 200, ndjson: [{ type: 'info', data: `  ID: ${cp.id}` }, { type: 'complete', data: 'checkpoint created' }] };
  }
  if (p[3] === 'checkpoints' && p[4] && method === 'DELETE') {
    if (fake.checkpointDeleteLatencyMs) await new Promise((res) => setTimeout(res, fake.checkpointDeleteLatencyMs));
    return (await fake.deleteCheckpoint(t, name, p[4]), { status: 204 });
  }
  if (sub === 'restore' && method === 'POST') return (fake.restore(t, name, String((json() as { id?: string }).id ?? '')), { status: 200, json: record(fake.view(fake.get(name))) });
  return { status: 404, json: { error: 'not found' } };
}

export type FakeSpritesServer = { url: string; fake: FakeSprites; close(): Promise<void> };

export async function startFakeSprites(fake = new FakeSprites()): Promise<FakeSpritesServer> {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url ?? '/', 'http://fake.sprites');
      const bearer = /^Bearer (.+)$/.exec(req.headers.authorization ?? '')?.[1];
      route(fake, req.method ?? 'GET', url.pathname, url.searchParams, bearer, Buffer.concat(chunks), /^FlyV1 (.+)$/.exec(req.headers.authorization ?? '')?.[1])
        .catch((err: unknown): Out => (err instanceof FakeSpritesError ? { status: err.status, json: err.body } : { status: 500, json: { error: String(err) } }))
        .then((out) => {
          const op = `${req.method} ${url.pathname}`;
          fake.calls.push({ token: (bearer ?? '').slice(0, 12), op, status: out.status });
          if (out.stream) return out.stream(res);
          if (out.ndjson) {
            res.writeHead(out.status, { 'content-type': 'application/x-ndjson' });
            res.end(out.ndjson.map((l: unknown) => JSON.stringify(l)).join('\n') + '\n');
          } else if (out.json !== undefined) {
            res.writeHead(out.status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(out.json));
          } else {
            res.writeHead(out.status);
            res.end();
          }
        });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${port}`, fake, close: () => new Promise((resolve) => server.close(() => resolve())) };
}

function policyOf(p: Record<string, unknown>): FakeConnection['accessPolicy'] {
  return { namePrefix: p.name_prefix as string | undefined, spriteLabels: p.sprite_labels as string[] | undefined, allowedEndpoints: p.allowed_endpoints as string[] | undefined, blockedEndpoints: p.blocked_endpoints as string[] | undefined };
}

function connectionJson(c: ReturnType<typeof viewConnection>): Record<string, unknown> {
  return {
    id: c.id,
    provider: c.provider,
    provider_account_name: c.name,
    provider_info: { base_api_url: c.baseApiUrl },
    access_policy: { name_prefix: c.accessPolicy.namePrefix, sprite_labels: c.accessPolicy.spriteLabels, allowed_endpoints: c.accessPolicy.allowedEndpoints, blocked_endpoints: c.accessPolicy.blockedEndpoints },
  };
}

type RawConfig = { auto_idle?: string | boolean; max_ram_gb?: number; max_cpus?: number };

function configFrom(c: RawConfig): Sprite['config'] {
  return { ...(c.auto_idle !== undefined ? { autoIdle: c.auto_idle } : {}), ...(c.max_ram_gb !== undefined ? { maxRamGb: c.max_ram_gb } : {}), ...(c.max_cpus !== undefined ? { maxCpus: c.max_cpus } : {}) };
}
