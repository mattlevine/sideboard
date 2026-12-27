import {
  SPRITES_API,
  SPRITES_API_VERSION,
  SpritesApiError,
  type Connection,
  type CustomApiConnection,
  type ExecResult,
  type MintedToken,
  type NetworkRule,
  type Sprite,
  type ServiceGrant,
  type SpriteCheckpoint,
  type SpriteServiceDef,
  type SpriteServiceInfo,
  type SpritesApi,
  type SpriteStatus,
  type TokenInfo,
  type TokenSpec,
  type UsageRow,
} from './sprites-api.js';
import { UsageReader, type UsageWindow } from './usage-windows.js';

/**
 * The Sprites API over HTTPS (docs/system/self-hosted-cloud.md §21), bound to
 * one token. Responses are parsed as the phase 0 spikes saw them: records in
 * snake_case, NDJSON for exec, fork, stop and checkpoint, and errors as either
 * `{"error": "…"}` or `{"error": {"code", "message"}}`. Tokens are never
 * logged or put in an error message.
 */

type Raw = Record<string, unknown>;

const STATUSES: SpriteStatus[] = ['running', 'warm', 'suspended', 'cold', 'error', 'deleting'];

export function spriteFromRecord(r: Raw): Sprite {
  const config = (r.config ?? {}) as Raw;
  const spend = (r.spend_limit ?? {}) as Raw;
  const lastStart = (r.last_start ?? null) as Raw | null;
  const status = STATUSES.includes(r.status as SpriteStatus) ? (r.status as SpriteStatus) : 'error';
  const lastRunning = typeof r.last_running_at === 'string' ? Date.parse(r.last_running_at) : null;
  const created = typeof r.created_at_ms === 'number' ? r.created_at_ms : typeof r.created_at === 'string' ? Date.parse(r.created_at) : 0;
  return {
    name: String(r.name ?? ''),
    status,
    labels: Array.isArray(r.labels) ? r.labels.map(String) : [],
    config: {
      autoIdle: config.auto_idle as string | boolean | undefined,
      imageUrl: typeof config.image_url === 'string' ? config.image_url : undefined,
      ...(typeof config.max_ram_gb === 'number' ? { maxRamGb: config.max_ram_gb } : {}),
      ...(typeof config.max_cpus === 'number' ? { maxCpus: config.max_cpus } : {}),
    },
    spendLimitCents: typeof spend.amount_cents === 'number' ? spend.amount_cents : null,
    url: { auth: String(((r.url_settings ?? {}) as Raw).auth ?? 'sprite'), privateAccess: String(((r.url_settings ?? {}) as Raw).private_access ?? 'admins') },
    createdAt: created,
    lastStartAt: lastStart && typeof lastStart.at_ms === 'number' ? lastStart.at_ms : null,
    lastRunningAt: lastRunning !== null && Number.isFinite(lastRunning) ? lastRunning : null,
    ...(typeof r.url === 'string' ? { publicUrl: r.url } : {}),
  };
}

/** Whether a service record says it runs; undefined when it does not say. */
function runningOf(v: Raw): boolean | undefined {
  const running = (v.runtime as Raw | undefined)?.running;
  if (typeof running === 'boolean') return running;
  const status = (v.state as Raw | undefined)?.status;
  return typeof status === 'string' ? status === 'running' : undefined;
}

function errorOf(status: number, text: string): SpritesApiError {
  let code = 'error';
  let message = text.slice(0, 300);
  try {
    const body = JSON.parse(text) as { error?: unknown; code?: unknown };
    const e = body.error;
    if (typeof e === 'string') {
      message = e;
      code = typeof body.code === 'string' ? body.code : (/: ([a-z_]+)/.exec(e)?.[1] ?? e.replace(/\W+/g, '_').slice(0, 40));
    } else if (e && typeof e === 'object') {
      code = String((e as Raw).code ?? 'error');
      message = String((e as Raw).message ?? code);
    }
  } catch {
    // not JSON: keep the text
  }
  return new SpritesApiError(status, code, message);
}

/** NDJSON lines, or a single JSON body. An `{"error": …}` line fails the call (exec and fork report errors in-stream). */
function lines(text: string, status: number): Raw[] {
  const out: Raw[] = [];
  for (const line of text.split('\n')) {
    const l = line.trim();
    if (!l) continue;
    const obj = JSON.parse(l) as Raw;
    if (obj.error !== undefined && obj.type !== 'exec') throw errorOf(status, l);
    out.push(obj);
  }
  return out;
}

export class SpritesHttp implements SpritesApi {
  constructor(
    private readonly token: string,
    private readonly base = SPRITES_API,
    private readonly opts: { timeoutMs?: number } = {},
  ) {}

  /** `timeoutMs` lengthens this request (a long exec); `capMs` shortens it (Lock's budget, review blocker 7). */
  private async call(method: string, path: string, body?: unknown, extra: { raw?: string; contentType?: string; timeoutMs?: number; capMs?: number } = {}): Promise<{ status: number; text: string }> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, 'sprites-api-version': SPRITES_API_VERSION };
    let payload: string | undefined;
    if (extra.raw !== undefined) {
      payload = extra.raw;
      headers['content-type'] = extra.contentType ?? 'application/octet-stream';
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(`${this.base}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(Math.max(1, Math.min(Math.max(this.opts.timeoutMs ?? 120_000, extra.timeoutMs ?? 0), extra.capMs ?? Infinity))) });
    const text = await res.text();
    if (res.status >= 400) throw errorOf(res.status, text);
    return { status: res.status, text };
  }

  private async json(method: string, path: string, body?: unknown, extra: { capMs?: number } = {}): Promise<Raw> {
    const { text } = await this.call(method, path, body, extra);
    return text ? (JSON.parse(text) as Raw) : {};
  }

  private sprite(name: string): string {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(name)) throw new SpritesApiError(400, 'bad_name', 'not a Sprite name');
    return `/v1/sprites/${encodeURIComponent(name)}`;
  }

  async listSprites(): Promise<Sprite[]> {
    const r = await this.json('GET', '/v1/sprites');
    const data = (Array.isArray(r.data) ? r.data : Array.isArray(r.sprites) ? r.sprites : []) as Raw[];
    return data.map(spriteFromRecord);
  }

  async getSprite(name: string, opts: { capMs?: number } = {}): Promise<Sprite | null> {
    try {
      return spriteFromRecord(await this.json('GET', this.sprite(name), undefined, opts));
    } catch (err) {
      if (err instanceof SpritesApiError && err.status === 404) return null;
      throw err;
    }
  }

  async createSprite(input: { name: string; labels?: string[]; config?: Sprite['config'] }): Promise<Sprite> {
    const body: Raw = { name: input.name };
    if (input.labels) body.labels = input.labels;
    if (input.config) body.config = configBody(input.config);
    return spriteFromRecord(await this.json('POST', '/v1/sprites', body));
  }

  async forkSprite(source: string, checkpointId: string, newName: string): Promise<Sprite> {
    const { status, text } = await this.call('POST', `${this.sprite(source)}/fork`, { id: checkpointId, new_sprite_name: newName });
    const done = lines(text, status).find((l) => l.type === 'fork');
    if (!done || typeof done.sprite !== 'object') throw new SpritesApiError(502, 'fork_incomplete', 'the fork stream ended without the new Sprite');
    return spriteFromRecord(done.sprite as Raw);
  }

  async destroySprite(name: string): Promise<void> {
    await this.call('DELETE', this.sprite(name));
  }

  async startSprite(name: string): Promise<void> {
    await this.call('POST', `${this.sprite(name)}/start`);
  }

  async stopSprite(name: string, opts: { cold: boolean }): Promise<void> {
    const { status, text } = await this.call('POST', `${this.sprite(name)}/stop`, opts.cold ? { cold: true } : {});
    lines(text, status);
  }

  async keepAwake(name: string, durationMs: number): Promise<{ until: number }> {
    const r = await this.json('POST', `${this.sprite(name)}/keep-awake`, { duration_ms: Math.round(durationMs) });
    return { until: Number(r.keep_awake_until_ms ?? 0) };
  }

  async releaseKeepAwake(name: string): Promise<void> {
    await this.call('DELETE', `${this.sprite(name)}/keep-awake`);
  }

  async exec(name: string, argv: string[], opts: { user?: string; timeoutMs?: number } = {}): Promise<ExecResult> {
    const body: Raw = { argv, timeout_ms: opts.timeoutMs ?? 60_000 };
    if (opts.user) body.user = opts.user;
    // The request lives as long as the command may: the client's own 120 s cut a 10-minute template setup short (measured in phase 3).
    const { status, text } = await this.call('POST', `${this.sprite(name)}/exec`, body, { timeoutMs: (opts.timeoutMs ?? 60_000) + 30_000 });
    const done = lines(text, status).find((l) => l.type === 'exec');
    if (!done) throw new SpritesApiError(502, 'exec_incomplete', 'the exec stream ended without a result');
    if (done.error !== undefined) throw errorOf(status, JSON.stringify({ error: done.error }));
    return { exitCode: Number(done.exit_status ?? -1), stdout: String(done.stdout ?? ''), stderr: String(done.stderr ?? '') };
  }

  async writeFile(name: string, path: string, data: string, mode = '0644'): Promise<void> {
    await this.call('PUT', `${this.sprite(name)}/fs/write?path=${encodeURIComponent(path)}&mode=${encodeURIComponent(mode)}`, undefined, { raw: data });
  }

  async getPolicy(name: string): Promise<NetworkRule[]> {
    const r = await this.json('GET', `${this.sprite(name)}/policy/network`);
    return (Array.isArray(r.rules) ? r.rules : []) as NetworkRule[];
  }

  async setPolicy(name: string, rules: NetworkRule[]): Promise<void> {
    await this.call('POST', `${this.sprite(name)}/policy/network`, { rules });
  }

  async listCheckpoints(name: string, opts: { capMs?: number } = {}): Promise<SpriteCheckpoint[]> {
    const { text } = await this.call('GET', `${this.sprite(name)}/checkpoints`, undefined, opts);
    const r = JSON.parse(text || '[]') as unknown;
    const list = (Array.isArray(r) ? r : ((r as Raw).checkpoints ?? (r as Raw).data ?? [])) as Raw[];
    return list
      .filter((c) => typeof c.id === 'string' && c.id !== 'current')
      .map((c) => ({ id: String(c.id), createdAt: typeof c.create_time === 'string' ? Date.parse(c.create_time) : Number(c.created_at ?? 0), comment: typeof c.comment === 'string' ? c.comment : undefined }));
  }

  async createCheckpoint(name: string, comment?: string): Promise<SpriteCheckpoint> {
    const { status, text } = await this.call('POST', `${this.sprite(name)}/checkpoint`, comment ? { comment } : {});
    const id = lines(text, status)
      .map((l) => /ID:\s*(\S+)/.exec(String(l.data ?? ''))?.[1])
      .find(Boolean);
    if (!id) throw new SpritesApiError(502, 'checkpoint_incomplete', 'the checkpoint stream named no id');
    return { id, createdAt: Date.now(), comment };
  }

  async deleteCheckpoint(name: string, id: string, opts: { capMs?: number } = {}): Promise<void> {
    await this.call('DELETE', `${this.sprite(name)}/checkpoints/${encodeURIComponent(id)}`, undefined, opts);
  }

  async restoreCheckpoint(name: string, id: string): Promise<void> {
    await this.call('POST', `${this.sprite(name)}/restore`, { id });
  }

  async updateSprite(name: string, patch: { labels?: string[]; config?: Sprite['config']; spendLimitCents?: number | null; url?: { auth: 'sprite'; privateAccess: 'admins' } }): Promise<void> {
    const body: Raw = {};
    if (patch.labels) body.labels = patch.labels;
    if (patch.config) body.config = configBody(patch.config);
    if (patch.spendLimitCents !== undefined) body.spend_limit = patch.spendLimitCents === null ? null : { amount_cents: patch.spendLimitCents };
    if (patch.url) body.url_settings = { auth: patch.url.auth, private_access: patch.url.privateAccess };
    await this.call('PUT', this.sprite(name), body);
  }

  /**
   * The list has two shapes. With the version header (measured 2026-12-27) it is `{data: {<name>: definition}}`,
   * and its entries no longer carry `runtime`, so what runs is read from each service's own record. Without the
   * header it is an array of `{name, state: {status}}` with no description or endpoint, and without `http` (seen
   * on a live host): those come from the Sprite's record, so both shapes name the same services.
   */
  async listServices(name: string): Promise<SpriteServiceInfo[]> {
    const r: unknown = await this.json('GET', `${this.sprite(name)}/services`);
    let entries: [string, Raw][];
    if (Array.isArray(r)) {
      const sprite = await this.json('GET', this.sprite(name));
      const defs = ((sprite.services ?? (sprite.service_manifest as Raw | undefined)?.services) ?? {}) as Record<string, Raw>;
      const listed = new Map((r as Raw[]).map((s) => [String(s.name), s]));
      entries = [...new Set([...Object.keys(defs), ...listed.keys()])].map((n) => [n, { ...defs[n], ...listed.get(n) }]);
    } else entries = Object.entries(((r as Raw).data ?? {}) as Record<string, Raw>);
    return Promise.all(
      entries.map(async ([svc, v]) => {
        const ep = v.endpoint as Raw | null | undefined;
        const running = runningOf(v) ?? runningOf(await this.serviceRecord(name, svc)) ?? false;
        return { name: svc, endpoint: ep && typeof ep.port === 'number' ? { port: ep.port, protocol: String(ep.protocol ?? '') } : null, running, ...(typeof v.description === 'string' ? { description: v.description } : {}) };
      }),
    );
  }

  /** One service with its `runtime`; empty if it went away since the list. */
  private async serviceRecord(name: string, service: string): Promise<Raw> {
    try {
      const r = await this.json('GET', `${this.sprite(name)}/services/${encodeURIComponent(service)}`);
      return (r.data ?? r) as Raw;
    } catch (err) {
      if (err instanceof SpritesApiError && err.status === 404) return {};
      throw err;
    }
  }

  async putService(name: string, service: string, def: SpriteServiceDef): Promise<void> {
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(service) || service.startsWith('sprite')) throw new SpritesApiError(400, 'bad_name', 'not a service name');
    const body: Raw = { process: { argv: def.argv, ...(def.env ? { env: def.env } : {}) } };
    if (def.endpoint) body.endpoint = def.endpoint;
    if (def.needs) body.needs = def.needs;
    if (def.description) body.description = def.description;
    await this.call('PUT', `${this.sprite(name)}/services/${service}`, body);
  }

  async restartService(name: string, service: string): Promise<void> {
    await this.call('POST', `${this.sprite(name)}/services/${encodeURIComponent(service)}/restart`);
  }

  async listGrants(): Promise<ServiceGrant[]> {
    const r = await this.json('GET', '/v1/service-grants');
    return ((r.data ?? []) as Raw[]).map((g) => ({
      id: String(g.id),
      service: String(g.service_name),
      sourceLabels: (((g.source ?? {}) as Raw).labels_all as string[] | undefined) ?? [],
      targetLabels: (((g.target ?? {}) as Raw).labels_all as string[] | undefined) ?? [],
      ...(typeof g.description === 'string' ? { description: g.description } : {}),
    }));
  }

  async createGrant(g: ServiceGrant): Promise<void> {
    await this.call('POST', '/v1/service-grants', { id: g.id, service_name: g.service, source: { labels_all: g.sourceLabels }, target: { labels_all: g.targetLabels }, ...(g.description ? { description: g.description } : {}) });
  }

  async deleteGrant(service: string, id: string): Promise<void> {
    await this.call('DELETE', `/v1/service-grants/${encodeURIComponent(service)}/${encodeURIComponent(id)}`);
  }

  async mintToken(spec: TokenSpec): Promise<MintedToken> {
    const body: Raw = { description: spec.description, ttl: spec.ttl };
    if (spec.namePrefix) body.name_prefix = spec.namePrefix;
    if (spec.sprites) body.sprites = spec.sprites;
    if (spec.maxSprites !== undefined) body.max_sprites = spec.maxSprites;
    if (spec.privileges) body.privileges = spec.privileges;
    const r = await this.json('POST', '/v1/tokens', body);
    return { id: String(r.id), token: String(r.token), expiresAt: typeof r.expires_at === 'string' ? r.expires_at : null };
  }

  async revokeToken(id: string): Promise<void> {
    await this.call('DELETE', `/v1/tokens/${encodeURIComponent(id)}`);
  }

  async listTokens(): Promise<TokenInfo[]> {
    const r = await this.json('GET', '/v1/tokens');
    return ((r.tokens ?? []) as Raw[]).map((t) => ({
      id: String(t.id),
      description: String(t.description ?? ''),
      revoked: t.revoked_at_ms !== null && t.revoked_at_ms !== undefined,
      createdAt: String(t.inserted_at ?? ''),
      lastUsedAt: typeof t.last_used_at === 'string' ? t.last_used_at : null,
    }));
  }

  async listConnections(): Promise<Connection[]> {
    const r = await this.json('GET', '/v1/oauth/connections');
    return ((r.connections ?? []) as Raw[]).map(connectionOf);
  }

  async createCustomApiConnection(c: CustomApiConnection): Promise<Connection> {
    const body: Raw = { name: c.name, base_api_url: c.baseApiUrl, access_token: c.credential, access_policy: policyBody(c.accessPolicy) };
    if (c.auth.method === 'header') Object.assign(body, { auth_method: 'header', auth_header_prefix: c.auth.prefix ?? 'Bearer' });
    else Object.assign(body, { auth_method: 'custom_header', auth_custom_header_name: c.auth.header });
    const r = await this.json('POST', '/v1/oauth/connections/custom_api', body);
    return connectionOf((r.connection ?? r) as Raw);
  }

  /**
   * Measured in phase 3: only `PUT /v1/oauth/connections/custom_api/{id}` replaces a custom API
   * key; the generic `PUT /v1/oauth/connections/{id}` answers 200 and keeps the old one. Both need
   * `access_policy` (400 without it), so the current one is sent back with the new token.
   */
  async replaceConnectionCredential(id: string, credential: string): Promise<void> {
    const c = (await this.listConnections()).find((x) => x.id === id);
    if (!c) throw new SpritesApiError(404, 'connection_not_found', 'no such connection');
    await this.call('PUT', `/v1/oauth/connections/custom_api/${encodeURIComponent(id)}`, { access_token: credential, access_policy: policyBody(c.accessPolicy) });
  }

  async updateConnectionPolicy(id: string, accessPolicy: Connection['accessPolicy']): Promise<void> {
    await this.call('PUT', `/v1/oauth/connections/${encodeURIComponent(id)}`, { access_policy: policyBody(accessPolicy) });
  }

  async deleteConnection(id: string): Promise<void> {
    await this.call('DELETE', `/v1/oauth/connections/${encodeURIComponent(id)}`);
  }

  private readonly usageReader = new UsageReader((w) => this.usageWindow(w));

  async usage(startIso: string): Promise<UsageRow[]> {
    return this.usageReader.read(Date.parse(startIso));
  }

  private async usageWindow(w: UsageWindow): Promise<UsageRow[]> {
    const at = (t: number) => encodeURIComponent(new Date(t).toISOString());
    const r = await this.json('GET', `/v1/usage?start=${at(w.start)}${w.end === null ? '' : `&end=${at(w.end)}`}&group_by=sprite`);
    return ((r.usage ?? []) as Raw[]).map((u) => ({
      sprite: String(u.sprite_ref ?? '').split('/').pop() ?? '',
      cpuSec: Number(u.cpu_time_sec ?? 0),
      memoryByteSec: Number(u.reserved_memory_byte_sec ?? 0),
      hotStorageByteSec: Number(u.hot_storage_byte_sec ?? 0),
      writeRequests: Number(u.storage_write_requests ?? 0),
      lastRecordedAt: typeof u.last_recorded_at === 'string' ? Date.parse(u.last_recorded_at) : null,
    }));
  }

  async followChanges(name: string, onChange: (s: Sprite) => void, signal: AbortSignal): Promise<void> {
    const res = await fetch(`${this.base}${this.sprite(name)}/changefeed`, { headers: { authorization: `Bearer ${this.token}`, 'sprites-api-version': SPRITES_API_VERSION }, signal });
    if (res.status >= 400) throw errorOf(res.status, await res.text());
    const decoder = new TextDecoder();
    let buf = '';
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        const ev = JSON.parse(line) as Raw;
        if (ev.type === 'sprite' && ev.sprite && typeof ev.sprite === 'object') onChange(spriteFromRecord(ev.sprite as Raw));
      }
    }
  }
}

/**
 * An org token from the person's Fly login (`Authorization: FlyV1 <token>`), as
 * `sprite org auth` does, without the CLI's local state (§21.18: after a
 * logout the CLI minted tokens it never saved). The caller revokes it by id.
 */
export async function mintOrgToken(flyToken: string, org: string, description: string, base = SPRITES_API): Promise<string> {
  const scheme = flyToken.startsWith('FlyV1 ') ? flyToken : `FlyV1 ${flyToken}`;
  const res = await fetch(`${base}/v1/organizations/${encodeURIComponent(org)}/tokens`, {
    method: 'POST',
    headers: { authorization: scheme, 'content-type': 'application/json' },
    body: JSON.stringify({ description }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  if (res.status >= 400) throw errorOf(res.status, text);
  const token = (JSON.parse(text) as { token?: unknown }).token;
  if (typeof token !== 'string' || !token.startsWith('fm2_')) throw new SpritesApiError(502, 'no_token', 'the org token mint returned no token');
  return token;
}

function policyBody(p: Connection['accessPolicy']): Raw {
  const out: Raw = {};
  if (p.namePrefix) out.name_prefix = p.namePrefix;
  if (p.spriteLabels) out.sprite_labels = p.spriteLabels;
  if (p.allowedEndpoints) out.allowed_endpoints = p.allowedEndpoints;
  if (p.blockedEndpoints) out.blocked_endpoints = p.blockedEndpoints;
  return out;
}

function connectionOf(c: Raw): Connection {
  const policy = (c.access_policy ?? {}) as Raw;
  const info = (c.provider_info ?? {}) as Raw;
  return {
    id: String(c.id ?? ''),
    provider: String(c.provider ?? ''),
    name: String(c.provider_account_name ?? c.name ?? ''),
    baseApiUrl: typeof info.base_api_url === 'string' ? info.base_api_url : null,
    accessPolicy: {
      namePrefix: typeof policy.name_prefix === 'string' ? policy.name_prefix : undefined,
      spriteLabels: Array.isArray(policy.sprite_labels) ? policy.sprite_labels.map(String) : undefined,
      allowedEndpoints: Array.isArray(policy.allowed_endpoints) ? policy.allowed_endpoints.map(String) : undefined,
      blockedEndpoints: Array.isArray(policy.blocked_endpoints) ? policy.blocked_endpoints.map(String) : undefined,
    },
  };
}

function configBody(c: Sprite['config']): Raw {
  const out: Raw = {};
  if (c.autoIdle !== undefined) out.auto_idle = c.autoIdle;
  if (c.maxRamGb !== undefined) out.max_ram_gb = c.maxRamGb;
  if (c.maxCpus !== undefined) out.max_cpus = c.maxCpus;
  return out;
}
