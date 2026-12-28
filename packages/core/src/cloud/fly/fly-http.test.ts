import { describe, expect, it } from 'vitest';
import { FlyHttp, FlyHttpError } from './fly-http.js';
import type { FlyMachineSpec } from './fly-api.js';

/**
 * Recorded responses in the shapes of Fly's Machines API OpenAPI
 * (https://docs.fly.io/api/machines/openapi.json, read 2026-12-14). Each test
 * checks what the CLI sends; no request leaves this process.
 */

type Seen = { method: string; url: string; auth: string | null; body: unknown };

function recorded(routes: Record<string, { status?: number; body: unknown }>) {
  const seen: Seen[] = [];
  const fetchImpl = (async (url: string | URL, init?: RequestInit) => {
    const u = String(url).replace('https://api.machines.dev', '');
    const method = init?.method ?? 'GET';
    seen.push({ method, url: u, auth: new Headers(init?.headers).get('authorization'), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const route = routes[`${method} ${u.split('?')[0]}`];
    if (!route) return new Response(JSON.stringify({ error: 'not recorded' }), { status: 404 });
    return new Response(JSON.stringify(route.body), { status: route.status ?? 200 });
  }) as typeof fetch;
  return { seen, fetchImpl };
}

const SPEC: FlyMachineSpec = {
  name: 'matt-host',
  region: 'sjc',
  image: `ghcr.io/example/sideboard-cloud-host@sha256:${'cd'.repeat(32)}`,
  env: { SIDEBOARD_CLOUD_DEVICE_ID: 'cloud-x' },
  guest: { cpuKind: 'shared', cpus: 1, memoryMb: 256 },
  mount: { volume: 'host_data', path: '/data' },
  metadata: { 'sideboard-stack': 'matt' },
  services: [],
  restart: 'always',
};

describe('FlyHttp against recorded Machines API responses', () => {
  it('sends the token, and reads orgs from /v1/tokens/current', async () => {
    const { seen, fetchImpl } = recorded({
      'GET /v1/tokens/current': { body: { tokens: [{ token_id: 't1', org_slug: 'sideboard-stack', user: 'abc1234' }, { token_id: 't2', org_slug: 'personal' }] } },
    });
    expect(await new FlyHttp('fm2_token', { fetchImpl }).whoami()).toEqual({ orgs: ['sideboard-stack', 'personal'] });
    expect(seen[0]!.auth).toBe('Bearer fm2_token');
    await new FlyHttp('FlyV1 fm2_macaroon', { fetchImpl }).whoami();
    expect(seen[1]!.auth).toBe('FlyV1 fm2_macaroon');
  });

  it('creates the app on its custom network and reports a missing app as null', async () => {
    const { seen, fetchImpl } = recorded({
      'POST /v1/apps': { status: 201, body: { id: 'matt-host', created_at: 1 } },
      'GET /v1/apps/matt-host': { body: { id: 'x', name: 'matt-host', network: 'matt-cloud', organization: { slug: 'sideboard-stack' }, status: 'pending' } },
    });
    const fly = new FlyHttp('t', { fetchImpl });
    await fly.createApp({ name: 'matt-host', org: 'sideboard-stack', network: 'matt-cloud' });
    expect(seen[0]!.body).toEqual({ name: 'matt-host', org_slug: 'sideboard-stack', network: 'matt-cloud' });
    expect(await fly.getApp('matt-host')).toEqual({ name: 'matt-host', org: 'sideboard-stack', network: 'matt-cloud' });
    expect(await fly.getApp('nope')).toBeNull();
  });

  it('sets and unsets secrets in one call and returns the secrets version; lists names only', async () => {
    const { seen, fetchImpl } = recorded({
      'POST /v1/apps/matt-host/secrets': { body: { secrets: [{ name: 'A', digest: 'd' }], version: 7 } },
      'GET /v1/apps/matt-host/secrets': { body: { secrets: [{ name: 'SIDEBOARD_CLOUD_VAULT_KEY', digest: 'x', created_at: 'now' }] } },
    });
    const fly = new FlyHttp('t', { fetchImpl });
    expect(await fly.setSecrets('matt-host', { A: 'canary' })).toBe(7);
    expect(await fly.unsetSecrets('matt-host', ['SIDEBOARD_CLOUD_OWNER_SECRET', 'SIDEBOARD_CLOUD_ENROLL_TOKEN'])).toBe(7);
    expect(seen[1]!.body).toEqual({ values: { SIDEBOARD_CLOUD_OWNER_SECRET: null, SIDEBOARD_CLOUD_ENROLL_TOKEN: null } });
    expect(await fly.listSecrets('matt-host')).toEqual(['SIDEBOARD_CLOUD_VAULT_KEY']);
  });

  it('creates the volume with scheduled snapshots off and 1-day retention', async () => {
    const { seen, fetchImpl } = recorded({
      'POST /v1/apps/matt-host/volumes': { body: { id: 'vol_1', name: 'host_data', region: 'sjc', size_gb: 1, auto_backup_enabled: false, snapshot_retention: 1 } },
    });
    const vol = await new FlyHttp('t', { fetchImpl }).createVolume('matt-host', { name: 'host_data', region: 'sjc', sizeGb: 1 });
    expect(seen[0]!.body).toMatchObject({ auto_backup_enabled: false, snapshot_retention: 1, size_gb: 1 });
    expect(vol).toMatchObject({ autoBackupEnabled: false, snapshotRetention: 1 });
  });

  it('creates the machine with no services key, the volume by id, and min_secrets_version (check 9, fly half)', async () => {
    const { seen, fetchImpl } = recorded({
      'GET /v1/apps/matt-host/volumes': { body: [{ id: 'vol_1', name: 'host_data', region: 'sjc', size_gb: 1 }] },
      'POST /v1/apps/matt-host/machines': { body: { id: 'm1', state: 'created', region: 'sjc', config: { image: SPEC.image, metadata: SPEC.metadata } } },
      'GET /v1/apps/matt-host/ip_assignments': { body: { ips: [] } },
    });
    const fly = new FlyHttp('t', { fetchImpl });
    const machine = await fly.createMachine('matt-host', SPEC, 3);
    const body = seen.find((s) => s.method === 'POST')!.body as { config: Record<string, unknown>; min_secrets_version: number };
    expect('services' in body.config).toBe(false);
    expect(body.config).toMatchObject({
      image: SPEC.image,
      guest: { cpu_kind: 'shared', cpus: 1, memory_mb: 256 },
      mounts: [{ volume: 'vol_1', path: '/data' }],
      restart: { policy: 'always' },
    });
    expect(body.min_secrets_version).toBe(3);
    expect(machine).toMatchObject({ id: 'm1', image: SPEC.image });
    expect(await fly.listIps('matt-host')).toEqual([]);
  });

  it('restarts by updating with its own config and the secrets version, waits for the new version, refusing a machine with services', async () => {
    const { seen, fetchImpl } = recorded({
      'GET /v1/apps/matt-host/machines/m1': { body: { id: 'm1', config: { image: SPEC.image } } },
      'POST /v1/apps/matt-host/machines/m1': { body: { id: 'm1', state: 'replacing', version: '01JNEWVERSION0000000000000' } },
      'GET /v1/apps/matt-host/machines/m1/wait': { body: { ok: true } },
      'GET /v1/apps/matt-host/machines/m2': { body: { id: 'm2', config: { image: SPEC.image, services: [{ internal_port: 80 }] } } },
    });
    const fly = new FlyHttp('t', { fetchImpl });
    const version = await fly.restartMachine('matt-host', 'm1', 9);
    expect(seen[1]!.body).toEqual({ config: { image: SPEC.image }, min_secrets_version: 9 });
    // The wait names the new machine version, so it cannot return on the one being replaced.
    expect(version).toBe('01JNEWVERSION0000000000000');
    await fly.waitMachine('matt-host', 'm1', 'started', 60, version);
    expect(seen[2]!.url).toBe('/v1/apps/matt-host/machines/m1/wait?state=started&timeout=60&version=01JNEWVERSION0000000000000');
    await expect(fly.restartMachine('matt-host', 'm2', 9)).rejects.toThrow('has services');
  });

  it('refuses to restart a host Machine with any service, the old Sprites route included: no cloud host has a public port (§2.4, §21.24)', async () => {
    // What `fly machine update --port 443:8080/tcp:tls:http` left in the config before the host moved onto a Sprite.
    const route = [{ protocol: 'tcp', internal_port: 8080, ports: [{ port: 443, handlers: ['tls', 'http'] }], autostart: false, autostop: 'off' }];
    const { seen, fetchImpl } = recorded({
      'GET /v1/apps/matt-host/machines/m1': { body: { id: 'm1', config: { image: SPEC.image, services: route } } },
      'POST /v1/apps/matt-host/machines/m1': { body: { id: 'm1', version: 'v2' } },
    });
    const fly = new FlyHttp('t', { fetchImpl });
    await expect(fly.restartMachine('matt-host', 'm1', 9)).rejects.toThrow('has services');
    expect(seen.some((r) => r.method === 'POST')).toBe(false);
  });

  it('reads the identity key through the exec endpoint with `command`', async () => {
    const { seen, fetchImpl } = recorded({
      'POST /v1/apps/matt-host/machines/m1/exec': { body: { stdout: 'KEY\n', stderr: '', exit_code: 0, exit_signal: 0 } },
    });
    const out = await new FlyHttp('t', { fetchImpl }).exec('matt-host', 'm1', ['cat', '/data/identity.pub']);
    expect(seen[0]!.body).toEqual({ command: ['cat', '/data/identity.pub'], timeout: 30 });
    expect(out).toEqual({ stdout: 'KEY\n', stderr: '', exitCode: 0 });
  });

  it('classifies IP assignments, and surfaces Fly errors without the token', async () => {
    const { fetchImpl } = recorded({
      'GET /v1/apps/matt-host/ip_assignments': { body: { ips: [{ ip: 'fdaa:0:1::2' }, { ip: '66.241.124.1', shared: true }, { ip: '2a09::1' }] } },
      'DELETE /v1/apps/gone': { status: 403, body: { error: 'unauthorized' } },
    });
    const fly = new FlyHttp('secret-token', { fetchImpl });
    expect(await fly.listIps('matt-host')).toEqual([
      { address: 'fdaa:0:1::2', type: 'private_v6' },
      { address: '66.241.124.1', type: 'shared_v4' },
      { address: '2a09::1', type: 'public' },
    ]);
    const err = await fly.deleteApp('gone').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FlyHttpError);
    expect(String(err)).not.toContain('secret-token');
  });
});

describe('FlyHttp.personalOrgSlug', () => {
  it('asks Fly’s GraphQL API for the personal org’s real slug, and answers null when it cannot', async () => {
    const seen: { url: string; auth: string; query: string }[] = [];
    let status = 200;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen.push({ url, auth: (init.headers as Record<string, string>).Authorization!, query: (JSON.parse(String(init.body)) as { query: string }).query });
      return new Response(JSON.stringify(status === 200 ? { data: { organization: { rawSlug: 'sam-personal-123' } } } : { errors: [] }), { status });
    }) as unknown as typeof fetch;
    expect(await new FlyHttp('fm2_token', { fetchImpl }).personalOrgSlug()).toBe('sam-personal-123');
    expect(seen[0]).toMatchObject({ url: 'https://api.fly.io/graphql', auth: 'Bearer fm2_token' });
    expect(seen[0]!.query).toContain('organization(slug: "personal") { rawSlug }');
    status = 401;
    expect(await new FlyHttp('fm2_token', { fetchImpl }).personalOrgSlug()).toBeNull();
  });
});
