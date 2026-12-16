import {
  SPRITES_API,
  SPRITES_API_VERSION,
  SpritesApiError,
  type ExecResult,
  type MintedToken,
  type NetworkRule,
  type Sprite,
  type SpriteCheckpoint,
  type SpritesApi,
  type SpriteStatus,
  type TokenInfo,
  type TokenSpec,
} from './sprites-api.js';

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
    config: { autoIdle: config.auto_idle as string | boolean | undefined, imageUrl: typeof config.image_url === 'string' ? config.image_url : undefined },
    spendLimitCents: typeof spend.amount_cents === 'number' ? spend.amount_cents : null,
    createdAt: created,
    lastStartAt: lastStart && typeof lastStart.at_ms === 'number' ? lastStart.at_ms : null,
    lastRunningAt: lastRunning !== null && Number.isFinite(lastRunning) ? lastRunning : null,
  };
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

  private async call(method: string, path: string, body?: unknown, extra: { raw?: string; contentType?: string } = {}): Promise<{ status: number; text: string }> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.token}`, 'sprites-api-version': SPRITES_API_VERSION };
    let payload: string | undefined;
    if (extra.raw !== undefined) {
      payload = extra.raw;
      headers['content-type'] = extra.contentType ?? 'application/octet-stream';
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(`${this.base}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(this.opts.timeoutMs ?? 120_000) });
    const text = await res.text();
    if (res.status >= 400) throw errorOf(res.status, text);
    return { status: res.status, text };
  }

  private async json(method: string, path: string, body?: unknown): Promise<Raw> {
    const { text } = await this.call(method, path, body);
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

  async getSprite(name: string): Promise<Sprite | null> {
    try {
      return spriteFromRecord(await this.json('GET', this.sprite(name)));
    } catch (err) {
      if (err instanceof SpritesApiError && err.status === 404) return null;
      throw err;
    }
  }

  async createSprite(input: { name: string; labels?: string[]; config?: Sprite['config'] }): Promise<Sprite> {
    const body: Raw = { name: input.name };
    if (input.labels) body.labels = input.labels;
    if (input.config?.autoIdle !== undefined) body.config = { auto_idle: input.config.autoIdle };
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
    const { status, text } = await this.call('POST', `${this.sprite(name)}/exec`, body);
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

  async listCheckpoints(name: string): Promise<SpriteCheckpoint[]> {
    const { text } = await this.call('GET', `${this.sprite(name)}/checkpoints`);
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

  async deleteCheckpoint(name: string, id: string): Promise<void> {
    await this.call('DELETE', `${this.sprite(name)}/checkpoints/${encodeURIComponent(id)}`);
  }

  async restoreCheckpoint(name: string, id: string): Promise<void> {
    await this.call('POST', `${this.sprite(name)}/restore`, { id });
  }

  async updateSprite(name: string, patch: { labels?: string[]; config?: Sprite['config']; spendLimitCents?: number | null }): Promise<void> {
    const body: Raw = {};
    if (patch.labels) body.labels = patch.labels;
    if (patch.config) body.config = { auto_idle: patch.config.autoIdle };
    if (patch.spendLimitCents !== undefined) body.spend_limit = patch.spendLimitCents === null ? null : { amount_cents: patch.spendLimitCents };
    await this.call('PUT', this.sprite(name), body);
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
