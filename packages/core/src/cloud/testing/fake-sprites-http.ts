import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NetworkRule, Sprite, TokenSpec } from '../sprites/sprites-api.js';
import { FakeSprites, FakeSpritesError } from './fake-sprites.js';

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
    config: { auto_idle: s.config.autoIdle ?? true, image_url: s.config.imageUrl ?? null },
    spend_limit: { amount_cents: s.spendLimitCents, reached: false },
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

type Out = { status: number; json?: unknown; ndjson?: unknown[] };

async function route(fake: FakeSprites, method: string, path: string, query: URLSearchParams, bearer: string | undefined, body: Buffer): Promise<Out> {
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
  if (p[1] !== 'sprites') return { status: 404, json: { error: 'not found' } };
  const name = p[2];
  const sub = p.slice(3).join('/');
  if (!name) {
    if (method === 'GET') return { status: 200, json: { data: fake.list(t).map(record) } };
    if (method === 'POST') {
      const b = json() as { name: string; labels?: string[]; config?: { auto_idle?: string | boolean } };
      const config = b.config ? { autoIdle: b.config.auto_idle } : undefined;
      return { status: 201, json: record(fake.create(t, { name: b.name, labels: b.labels, config: config && config.autoIdle !== undefined ? config : undefined })) };
    }
  }
  if (sub === '' && method === 'GET') return (fake.check(t, 'read', name), { status: 200, json: record(fake.view(fake.get(name))) });
  if (sub === '' && method === 'DELETE') return (fake.destroy(t, name), { status: 204 });
  if (sub === '' && method === 'PUT') {
    const b = json() as { labels?: string[]; config?: { auto_idle?: string | boolean }; spend_limit?: { amount_cents: number } | null };
    return { status: 200, json: record(fake.update(t, name, { labels: b.labels, config: b.config ? { autoIdle: b.config.auto_idle } : undefined, spend_limit: b.spend_limit })) };
  }
  if (sub === 'fork' && method === 'POST') {
    const b = json() as { id?: string; new_sprite_name?: string };
    if (!b.id) return { status: 400, json: { error: { code: 'missing_checkpoint_id', message: 'Missing checkpoint id: pass the checkpoint as "id".' } } };
    const s = fake.fork(t, name, b.id, String(b.new_sprite_name ?? ''));
    return { status: 200, ndjson: [{ type: 'info', data: 'forking' }, { type: 'fork', sprite: record(s), sprite_name: s.name }] };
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
    const b = json() as { argv?: string[]; user?: string };
    const r = fake.exec(t, name, b.argv ?? [], b.user ?? 'sprite');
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
  if (p[3] === 'checkpoints' && p[4] && method === 'DELETE') return (await fake.deleteCheckpoint(t, name, p[4]), { status: 204 });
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
      route(fake, req.method ?? 'GET', url.pathname, url.searchParams, bearer, Buffer.concat(chunks))
        .catch((err: unknown): Out => (err instanceof FakeSpritesError ? { status: err.status, json: err.body } : { status: 500, json: { error: String(err) } }))
        .then((out) => {
          const op = `${req.method} ${url.pathname}`;
          fake.calls.push({ token: (bearer ?? '').slice(0, 12), op, status: out.status });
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
