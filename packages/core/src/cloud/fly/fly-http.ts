import { type FlyApi, type FlyExecResult, type FlyMachine, type FlyMachineSpec, type FlyMachineState, type FlyVolume, type HostCode } from './fly-api.js';
import { FLY_EVENTS_LIMIT, type FlySnapshot, type MachineEvent, type WorkspaceFlyApi, type WorkspaceMachineSpec } from './fly-workspaces.js';

/**
 * Fly's Machines API over HTTPS (https://docs.fly.io/api/machines, OpenAPI read
 * 2026-12-14), with the person's own token. No flyctl. Paths and bodies:
 * - apps: `POST /v1/apps {name, org_slug, network}`, `GET|DELETE /v1/apps/{app}`
 * - secrets: `GET /v1/apps/{app}/secrets` (names and digests only),
 *   `POST /v1/apps/{app}/secrets {values}` (a null value deletes) → `{version}`
 * - volumes: `POST /v1/apps/{app}/volumes {name, region, size_gb,
 *   auto_backup_enabled, snapshot_retention}`
 * - machines: `POST /v1/apps/{app}/machines {region, config, min_secrets_version}`;
 *   an update (`POST …/machines/{id}`) with `min_secrets_version` is how a
 *   running machine picks up new secrets; `GET …/wait?state=` blocks up to 60 s
 * - exec: `POST …/machines/{id}/exec {command, timeout}` → `{stdout, stderr, exit_code}`
 * - IPs: `GET /v1/apps/{app}/ip_assignments`
 * - identity: `GET /v1/tokens/current`
 */

export const FLY_API_BASE = 'https://api.machines.dev';
/** Only `personalOrgSlug` uses it: the Machines API has no way to say which org is the personal one. */
export const FLY_GRAPHQL_URL = 'https://api.fly.io/graphql';

export class FlyHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

type Json = Record<string, unknown>;

export class FlyHttp implements FlyApi, WorkspaceFlyApi {
  constructor(
    private readonly token: string,
    private readonly opts: { base?: string; graphql?: string; fetchImpl?: typeof fetch } = {},
  ) {
    if (!token.trim()) throw new Error('A Fly token is required (FLY_API_TOKEN, or `fly auth token`).');
  }

  private auth(): string {
    return this.token.startsWith('FlyV1 ') ? this.token : `Bearer ${this.token}`;
  }

  async personalOrgSlug(): Promise<string | null> {
    const res = await (this.opts.fetchImpl ?? fetch)(this.opts.graphql ?? FLY_GRAPHQL_URL, {
      method: 'POST',
      headers: { Authorization: this.auth(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'query { organization(slug: "personal") { rawSlug } }' }),
      signal: AbortSignal.timeout(15_000),
    });
    const json = (await res.json().catch(() => null)) as { data?: { organization?: { rawSlug?: unknown } } } | null;
    const slug = json?.data?.organization?.rawSlug;
    return res.ok && typeof slug === 'string' && slug ? slug : null;
  }

  private async call(method: string, path: string, body?: unknown): Promise<{ status: number; json: unknown }> {
    const auth = this.auth();
    const res = await (this.opts.fetchImpl ?? fetch)(`${this.opts.base ?? FLY_API_BASE}${path}`, {
      method,
      headers: { Authorization: auth, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (res.status >= 400) {
      const raw = json && typeof json === 'object' && typeof (json as Json).error === 'string' ? String((json as Json).error) : text;
      // Redact before cutting: a cut can leave a token without the prefix the patterns look for.
      const detail = this.redact(raw).slice(0, 200);
      throw new FlyHttpError(res.status, this.redact(`Fly ${method} ${path.split('?')[0]}: ${res.status} ${detail}`));
    }
    return { status: res.status, json };
  }

  /** Fly may echo a token in an error; nothing that looks like one reaches a terminal or a log. */
  private redact(text: string): string {
    const bare = this.token.replace(/^FlyV1\s+/, '');
    let out = text.split(this.token).join('[redacted]').split(bare).join('[redacted]');
    out = out.replace(/FlyV1\s+\S+/g, '[redacted]').replace(/\bfm[12]_[A-Za-z0-9_+/=.-]+/g, '[redacted]').replace(/Bearer\s+\S+/gi, 'Bearer [redacted]');
    return out;
  }

  async getMachineEnv(app: string, id: string): Promise<Record<string, string>> {
    const { json } = await this.call('GET', `/v1/apps/${encodeURIComponent(app)}/machines/${encodeURIComponent(id)}`);
    const env = ((json as Json).config as Json | undefined)?.env;
    return env && typeof env === 'object' ? (env as Record<string, string>) : {};
  }

  async whoami(): Promise<{ orgs: string[] }> {
    const { json } = await this.call('GET', '/v1/tokens/current');
    const tokens = Array.isArray((json as Json)?.tokens) ? ((json as Json).tokens as Json[]) : [];
    return { orgs: [...new Set(tokens.map((t) => String(t.org_slug ?? '')).filter(Boolean))] };
  }

  async getApp(name: string) {
    try {
      const { json } = await this.call('GET', `/v1/apps/${encodeURIComponent(name)}`);
      const app = json as Json;
      return { name: String(app.name ?? name), org: String((app.organization as Json | undefined)?.slug ?? ''), network: String(app.network ?? '') };
    } catch (err) {
      if (err instanceof FlyHttpError && err.status === 404) return null;
      throw err;
    }
  }

  async createApp(input: { name: string; org: string; network: string }): Promise<void> {
    await this.call('POST', '/v1/apps', { name: input.name, org_slug: input.org, network: input.network });
  }

  async deleteApp(name: string): Promise<void> {
    await this.call('DELETE', `/v1/apps/${encodeURIComponent(name)}`);
  }

  async listSecrets(app: string): Promise<string[]> {
    const { json } = await this.call('GET', `/v1/apps/${encodeURIComponent(app)}/secrets`);
    const rows = Array.isArray((json as Json)?.secrets) ? ((json as Json).secrets as Json[]) : [];
    return rows.map((r) => String(r.name ?? '')).filter(Boolean).sort();
  }

  async setSecrets(app: string, values: Record<string, string>): Promise<number> {
    const { json } = await this.call('POST', `/v1/apps/${encodeURIComponent(app)}/secrets`, { values });
    return Number((json as Json)?.version ?? 0);
  }

  async unsetSecrets(app: string, names: string[]): Promise<number> {
    const values = Object.fromEntries(names.map((n) => [n, null]));
    const { json } = await this.call('POST', `/v1/apps/${encodeURIComponent(app)}/secrets`, { values });
    return Number((json as Json)?.version ?? 0);
  }

  async listVolumes(app: string): Promise<FlyVolume[]> {
    const { json } = await this.call('GET', `/v1/apps/${encodeURIComponent(app)}/volumes?limit=100`);
    return (Array.isArray(json) ? (json as Json[]) : []).map((v) => ({
      id: String(v.id),
      name: String(v.name),
      region: String(v.region ?? ''),
      sizeGb: Number(v.size_gb ?? 0),
      autoBackupEnabled: v.auto_backup_enabled === true,
      snapshotRetention: Number(v.snapshot_retention ?? 0),
    }));
  }

  async createVolume(app: string, input: { name: string; region: string; sizeGb: number }): Promise<FlyVolume> {
    // Scheduled snapshots off and the shortest retention, both at creation (§7).
    const { json } = await this.call('POST', `/v1/apps/${encodeURIComponent(app)}/volumes`, {
      name: input.name,
      region: input.region,
      size_gb: input.sizeGb,
      auto_backup_enabled: false,
      snapshot_retention: 1,
      encrypted: true,
    });
    const v = json as Json;
    return { id: String(v.id), name: String(v.name), region: String(v.region), sizeGb: Number(v.size_gb), autoBackupEnabled: v.auto_backup_enabled === true, snapshotRetention: Number(v.snapshot_retention) };
  }

  private machine(raw: Json): FlyMachine {
    const config = (raw.config as Json | undefined) ?? {};
    return {
      id: String(raw.id),
      state: String(raw.state) as FlyMachineState,
      image: String(config.image ?? ''),
      region: String(raw.region ?? ''),
      ...(typeof raw.instance_id === 'string' && raw.instance_id ? { version: raw.instance_id } : {}),
      metadata: ((config.metadata as Record<string, string> | undefined) ?? {}),
    };
  }

  async listMachines(app: string): Promise<FlyMachine[]> {
    const { json } = await this.call('GET', `/v1/apps/${encodeURIComponent(app)}/machines`);
    return (Array.isArray(json) ? (json as Json[]) : []).map((m) => this.machine(m));
  }

  private async volumeId(app: string, name: string): Promise<string> {
    const found = (await this.listVolumes(app)).find((v) => v.name === name);
    if (!found) throw new Error(`Fly: volume ${name} not found in ${app}`);
    return found.id;
  }

  /** The machine config: no `services` key at all, so no public port (§2.4). */
  async machineConfig(app: string, spec: FlyMachineSpec): Promise<Json> {
    return {
      image: spec.image,
      env: spec.env,
      guest: { cpu_kind: spec.guest.cpuKind, cpus: spec.guest.cpus, memory_mb: spec.guest.memoryMb },
      mounts: [{ volume: await this.volumeId(app, spec.mount.volume), path: spec.mount.path }],
      metadata: spec.metadata,
      restart: { policy: spec.restart },
    };
  }

  async createMachine(app: string, spec: FlyMachineSpec, minSecretsVersion?: number): Promise<FlyMachine> {
    const { json } = await this.call('POST', `/v1/apps/${encodeURIComponent(app)}/machines`, {
      name: spec.name,
      region: spec.region,
      config: await this.machineConfig(app, spec),
      ...(minSecretsVersion !== undefined ? { min_secrets_version: minSecretsVersion } : {}),
    });
    return this.machine(json as Json);
  }

  async restartMachine(app: string, id: string, minSecretsVersion?: number, env?: Record<string, string>): Promise<string | undefined> {
    return this.updateHost(app, id, minSecretsVersion, (config) => (env ? { ...config, env: { ...((config.env as Record<string, string> | undefined) ?? {}), ...env } } : config));
  }

  /** Fly pulls the pinned image as part of the update: there is nothing to put on the host first. */
  async stageHost(): Promise<void> {}

  switchHost(app: string, id: string, to: HostCode): Promise<string | undefined> {
    return this.updateHost(app, id, undefined, (config) => ({ ...config, image: to.image, metadata: { ...((config.metadata as Record<string, string> | undefined) ?? {}), 'sideboard-release': to.release } }));
  }

  revertHost(app: string, id: string, from: HostCode): Promise<string | undefined> {
    return this.switchHost(app, id, from);
  }

  /** Update the host's machine from its own config (mounts and the rest stay), refusing one with a service. */
  private async updateHost(app: string, id: string, minSecretsVersion: number | undefined, change: (config: Json) => Json): Promise<string | undefined> {
    const { json } = await this.call('GET', `/v1/apps/${encodeURIComponent(app)}/machines/${encodeURIComponent(id)}`);
    const config = (json as Json).config as Json | undefined;
    if (!config) throw new Error(`Fly: machine ${id} has no config.`);
    const services = config.services;
    if (Array.isArray(services) && services.length > 0) {
      throw new Error(`Fly: machine ${id} has services; the cloud host must have none. Not restarting it.`);
    }
    const { json: updated } = await this.call('POST', `/v1/apps/${encodeURIComponent(app)}/machines/${encodeURIComponent(id)}`, {
      config: change(config),
      ...(minSecretsVersion !== undefined ? { min_secrets_version: minSecretsVersion } : {}),
    });
    const version = (updated as Json | null)?.version ?? (updated as Json | null)?.instance_id;
    return typeof version === 'string' && version ? version : undefined;
  }

  async waitMachine(app: string, id: string, state: FlyMachineState, timeoutSeconds: number, version?: string): Promise<void> {
    const deadline = Date.now() + timeoutSeconds * 1000;
    for (;;) {
      const left = Math.max(1, Math.min(60, Math.ceil((deadline - Date.now()) / 1000)));
      try {
        await this.call('GET', `/v1/apps/${encodeURIComponent(app)}/machines/${encodeURIComponent(id)}/wait?state=${state}&timeout=${left}${version ? `&version=${encodeURIComponent(version)}` : ''}`);
        return;
      } catch (err) {
        if (!(err instanceof FlyHttpError) || err.status !== 408 || Date.now() >= deadline) throw err;
      }
    }
  }

  async exec(app: string, id: string, cmd: string[]): Promise<FlyExecResult> {
    const { json } = await this.call('POST', `/v1/apps/${encodeURIComponent(app)}/machines/${encodeURIComponent(id)}/exec`, { command: cmd, timeout: 30 });
    const r = json as Json;
    return { stdout: String(r.stdout ?? ''), stderr: String(r.stderr ?? ''), exitCode: Number(r.exit_code ?? 0) };
  }

  async listIps(app: string): Promise<{ address: string; type: string }[]> {
    const { json } = await this.call('GET', `/v1/apps/${encodeURIComponent(app)}/ip_assignments`);
    const rows = Array.isArray((json as Json)?.ips) ? ((json as Json).ips as Json[]) : [];
    return rows.map((r) => {
      const address = String(r.ip ?? '');
      const type = address.startsWith('fdaa:') ? 'private_v6' : r.egress ? 'egress' : r.shared ? 'shared_v4' : 'public';
      return { address, type };
    });
  }

  // ── The workspaces app (S2b; fly-workspaces.ts) ─────────────────────────

  private path(app: string, rest = ''): string {
    return `/v1/apps/${encodeURIComponent(app)}${rest}`;
  }

  async createWorkspaceVolume(app: string, input: { name: string; region: string; sizeGb: number }): Promise<FlyVolume> {
    return this.createVolume(app, input);
  }

  async destroyVolume(app: string, volumeId: string): Promise<void> {
    await this.call('DELETE', this.path(app, `/volumes/${encodeURIComponent(volumeId)}`));
  }

  async listSnapshots(app: string, volumeId: string): Promise<FlySnapshot[]> {
    const { json } = await this.call('GET', this.path(app, `/volumes/${encodeURIComponent(volumeId)}/snapshots`));
    return (Array.isArray(json) ? (json as Json[]) : []).map((s) => ({
      id: String(s.id ?? ''),
      createdAt: Date.parse(String(s.created_at ?? '')) || 0,
      retentionDays: typeof s.retention_days === 'number' ? s.retention_days : null,
    }));
  }

  async createSnapshot(app: string, volumeId: string): Promise<void> {
    await this.call('POST', this.path(app, `/volumes/${encodeURIComponent(volumeId)}/snapshots`));
  }

  private withIp(raw: Json): FlyMachine & { privateIp?: string } {
    const ip = typeof raw.private_ip === 'string' ? raw.private_ip : undefined;
    return { ...this.machine(raw), ...(ip ? { privateIp: ip } : {}) };
  }

  async createWorkspaceMachine(app: string, spec: WorkspaceMachineSpec): Promise<FlyMachine & { privateIp?: string }> {
    const { json } = await this.call('POST', this.path(app, '/machines'), {
      name: spec.name,
      region: spec.region,
      config: {
        image: spec.image,
        env: spec.env,
        guest: { cpu_kind: spec.guest.cpuKind, cpus: spec.guest.cpus, memory_mb: spec.guest.memoryMb },
        mounts: [{ volume: spec.volumeId, path: '/work' }],
        files: spec.files.map((f) => ({ guest_path: f.guestPath, raw_value: Buffer.from(f.rawValue).toString('base64') })),
        metadata: spec.metadata,
        // The lease watchdog stops the machine by exiting PID 1; it must stay stopped (§2.4).
        restart: { policy: 'no' },
      },
    });
    return this.withIp(json as Json);
  }

  async getMachine(app: string, id: string): Promise<(FlyMachine & { privateIp?: string }) | null> {
    try {
      const { json } = await this.call('GET', this.path(app, `/machines/${encodeURIComponent(id)}`));
      return this.withIp(json as Json);
    } catch (err) {
      if (err instanceof FlyHttpError && err.status === 404) return null;
      throw err;
    }
  }

  async startMachine(app: string, id: string): Promise<void> {
    await this.call('POST', this.path(app, `/machines/${encodeURIComponent(id)}/start`));
  }

  async stopMachine(app: string, id: string): Promise<void> {
    await this.call('POST', this.path(app, `/machines/${encodeURIComponent(id)}/stop`), {});
  }

  async destroyMachine(app: string, id: string): Promise<void> {
    await this.call('DELETE', this.path(app, `/machines/${encodeURIComponent(id)}?force=true`));
  }

  async machineEvents(app: string, id: string, limit: number): Promise<MachineEvent[]> {
    if (!Number.isInteger(limit) || limit <= 0 || limit > FLY_EVENTS_LIMIT) throw new Error(`Fly serves 1 to ${FLY_EVENTS_LIMIT} machine events per request, not ${limit}`);
    const { json } = await this.call('GET', this.path(app, `/machines/${encodeURIComponent(id)}/events?limit=${limit}`));
    return (Array.isArray(json) ? (json as Json[]) : []).map((e) => ({ type: String(e.type ?? ''), status: String(e.status ?? ''), timestamp: Number(e.timestamp ?? 0), ...(typeof e.id === 'string' ? { id: e.id } : {}) }));
  }

  async replaceMachineFiles(app: string, id: string, files: WorkspaceMachineSpec['files']): Promise<void> {
    const { json } = await this.call('GET', this.path(app, `/machines/${encodeURIComponent(id)}`));
    const config = ((json as Json).config as Json | undefined) ?? {};
    const paths = new Set(files.map((f) => f.guestPath));
    const kept = (Array.isArray(config.files) ? (config.files as Json[]) : []).filter((f) => !paths.has(String(f.guest_path)));
    await this.call('POST', this.path(app, `/machines/${encodeURIComponent(id)}`), {
      config: { ...config, files: [...kept, ...files.map((f) => ({ guest_path: f.guestPath, raw_value: Buffer.from(f.rawValue).toString('base64') }))] },
    });
  }

  async setMetadata(app: string, id: string, key: string, value: string): Promise<void> {
    await this.call('POST', this.path(app, `/machines/${encodeURIComponent(id)}/metadata/${encodeURIComponent(key)}`), { value });
  }

  async getMetadata(app: string, id: string): Promise<Record<string, string>> {
    const { json } = await this.call('GET', this.path(app, `/machines/${encodeURIComponent(id)}/metadata`));
    return json && typeof json === 'object' ? (json as Record<string, string>) : {};
  }
}
