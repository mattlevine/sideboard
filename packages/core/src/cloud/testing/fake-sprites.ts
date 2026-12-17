import { randomBytes } from 'node:crypto';
import type { CustomApiConnection, ExecResult, NetworkRule, Sprite, SpriteAction, SpriteCheckpoint, SpriteServiceDef, SpriteStatus, TokenInfo, TokenSpec } from '../sprites/sprites-api.js';
import { FakeServicePlane } from './fake-sprites-plane.js';

/**
 * A fake Sprites platform that enforces what the phase 0 spikes measured on a
 * real org (docs/system/self-hosted-cloud.md §21.1, §21.17, §21.18), so a
 * check that leans on a platform limit fails here when the product forgets it:
 *
 * - token scope: `name_prefix` on every Sprite a request names (source and
 *   target of a fork), per-Sprite actions, a lifetime create budget that
 *   counts forks, children never wider than their parent, revoke cascades;
 * - restricted tokens cannot set labels, idle config or spend limits, list or
 *   revoke tokens, restore in place, or mint when they carry a create budget;
 * - forks start `cold` and inherit labels, config and network policy, not the
 *   spend limit or checkpoints; a destroyed Sprite's checkpoints are gone;
 * - exec, `fs/write`, keep-awake, and **deleting a checkpoint of a stopped
 *   Sprite** all start it (measured: 204 and `running`, not `vm_not_running`);
 *   two deletes at once on one Sprite: the second gets 409;
 * - idle: 30 s after the last hold or session it goes `warm` (template
 *   `auto_idle: "warm"`) or `suspended`; warm and cold stops clear tmpfs and
 *   processes, a suspend keeps them; a checkpoint keeps the disk only.
 *
 * Served over HTTP by fake-sprites-http.ts, so the real client is exercised.
 */

export class FakeSpritesError extends Error {
  constructor(
    readonly status: number,
    readonly body: Record<string, unknown>,
  ) {
    super(`${status} ${JSON.stringify(body)}`);
  }
}

export const deny = (why: string) => new FakeSpritesError(403, { error: `token does not allow this request: ${why}` });
const notFound = () => new FakeSpritesError(404, { error: 'sprite not found', code: 'not_found' });

/** `def: null` is the default `http` service (the URL's, port 8080), which cannot be deleted. */
export type FakeService = { def: SpriteServiceDef | null; running: boolean };
const copyServices = (m: Map<string, FakeService>) => new Map([...m].map(([k, v]) => [k, { def: v.def ? { ...v.def, ...(v.def.env ? { env: { ...v.def.env } } : {}) } : null, running: v.running }]));



export type FakeToken = { id: string; token: string; parent: string | null; spec: TokenSpec | null; revoked: boolean; creates: number; description: string; createdAt: number; lastUsedAt: number | null };

export type FakeSprite = {
  name: string;
  status: SpriteStatus;
  labels: string[];
  config: Sprite['config'];
  spendLimitCents: number | null;
  url: Sprite['url'];
  /** The always-on URL, `https://<name>-<random>.sprites.app`: a Sprite created again under the same name gets another. */
  publicUrl: string;
  createdAt: number;
  lastStartAt: number | null;
  lastRunningAt: number | null;
  policy: NetworkRule[];
  /** Survives stops and checkpoints. */
  disk: Map<string, string>;
  /** Cleared by a warm or cold stop; kept by a suspend; never in a checkpoint. */
  tmpfs: Map<string, string>;
  checkpoints: { id: string; createdAt: number; comment?: string; disk: Map<string, string>; services: Map<string, FakeService> }[];
  /** Definitions, env included: a checkpoint holds them and a restore brings them back (measured, §21.24). */
  services: Map<string, FakeService>;
  nextCheckpoint: number;
  keepAwakeUntil: number;
  lastActivity: number;
  sessions: number;
  busy: boolean;
};

export type FakeConnection = { id: string; provider: 'custom_api'; name: string; baseApiUrl: string; credential: string; auth: CustomApiConnection['auth']; accessPolicy: CustomApiConnection['accessPolicy'] };

/** Measured on an awake, idle default Sprite (§21.9): ~0.3 CPU-s and ~80 storage writes a minute, ~380 MB. */
export const IDLE_RATES = { cpuPerSec: 0.005, memoryBytes: 380e6, writesPerSec: 80 / 60 };

export type ExecHandler = (sprite: FakeSprite, argv: string[], user: string) => ExecResult | null;

export const IDLE_MS = 30_000;
/** The exec API's limit on one argument, in bytes (measured: 8,192 runs, 8,193 is `invalid_argv`). */
export const EXEC_ARG_MAX = 8192;
const MAX_HOLD_MS = 3_600_000;

/** Platform presets for `{ include }`: the OS package mirrors a Sprite's `apt-get` uses (Ubuntu 26.04, measured working in phase 3). */
export const POLICY_PRESETS: Record<string, string[]> = { 'os-packages': ['archive.ubuntu.com', 'security.ubuntu.com', 'ports.ubuntu.com'] };

export class FakeSprites {
  readonly sprites = new Map<string, FakeSprite>();
  readonly tokens = new Map<string, FakeToken>();
  readonly calls: { token: string; op: string; sprite?: string; status: number }[] = [];
  /** Every `fs/write` from outside, as sent: what a check searches for a credential. */
  readonly writes: { sprite: string; path: string; data: string }[] = [];
  private execHandlers: ExecHandler[] = [];
  /** How long an exec takes to answer (a template setup runs for minutes). */
  execLatencyMs = 0;
  /** How long a checkpoint delete takes to answer (a slow or stuck platform; Lock must not wait on it). */
  checkpointDeleteLatencyMs = 0;
  clock = 1_800_000_000_000;
  /** The person's Fly login, as the mint endpoint accepts it. */
  flyLogin = `fm2_fly_login_${randomBytes(8).toString('hex')}`;
  /** How long a checkpoint delete holds the Sprite's one operation slot. */
  deleteMs = 5;
  readonly connections = new Map<string, FakeConnection>();
  /** Usage per Sprite name, kept after a destroy (the real usage API reports deleted Sprites). */
  readonly usage = new Map<string, { cpuSec: number; memoryByteSec: number; writes: number; at: number }>();
  private readonly watchers = new Map<string, Set<(s: Sprite) => void>>();

  watch(name: string, fn: (s: Sprite) => void): () => void {
    const set = this.watchers.get(name) ?? new Set();
    set.add(fn);
    this.watchers.set(name, set);
    return () => set.delete(fn);
  }

  private notify(s: FakeSprite): void {
    for (const fn of this.watchers.get(s.name) ?? []) fn(this.view(s));
  }

  now(): number {
    return this.clock;
  }

  /** An org (root) token: what the person's Fly login mints. */
  orgToken(description = 'Sprite SDK Token'): string {
    return this.addToken(null, null, description).token;
  }

  private addToken(parent: string | null, spec: TokenSpec | null, description: string): FakeToken {
    const t: FakeToken = { id: randomBytes(16).toString('hex'), token: `fm2_${randomBytes(24).toString('base64url')}`, parent, spec, revoked: false, creates: 0, description, createdAt: this.now(), lastUsedAt: null };
    this.tokens.set(t.id, t);
    return t;
  }

  onExec(handler: ExecHandler): void {
    this.execHandlers.push(handler);
  }

  // ── Tokens ──────────────────────────────────────────────────────────────

  /** The presenting token, after the revoke cascade: a revoked ancestor kills it (401). */
  auth(bearer: string | undefined): FakeToken {
    const t = [...this.tokens.values()].find((x) => x.token === bearer);
    if (!t || this.chain(t).some((x) => x.revoked)) throw new FakeSpritesError(401, { error: 'authentication failed' });
    t.lastUsedAt = this.now();
    return t;
  }

  private chain(t: FakeToken): FakeToken[] {
    const out = [t];
    for (let p = t.parent; p; p = this.tokens.get(p)?.parent ?? null) out.push(this.tokens.get(p)!);
    return out;
  }

  /** The specs along a token's chain, nearest first (none for the org login). */
  specs(t: FakeToken): TokenSpec[] {
    return this.chain(t).flatMap((x) => (x.spec ? [x.spec] : []));
  }

  restricted(t: FakeToken): boolean {
    return this.chain(t).some((x) => x.spec !== null);
  }

  /** Every level of the chain must allow `action` on `sprite` (and its name prefix). */
  check(t: FakeToken, action: SpriteAction, sprite: string): void {
    for (const x of this.chain(t)) {
      const s = x.spec;
      if (!s) continue;
      if (s.privileges && s.privileges.length > 0 && !s.privileges.includes('sprite.full_access')) throw deny(`sprite_action_not_allowed (:${action})`);
      if (s.namePrefix && !sprite.startsWith(s.namePrefix)) throw deny('sprite_name_prefix');
      if (s.sprites) {
        const allowed = [...(s.sprites[sprite] ?? []), ...(s.sprites['*'] ?? [])];
        if (!allowed.includes(action)) throw deny(`sprite_action_not_allowed (:${action})`);
      }
    }
  }

  /** A create spends one unit of every create budget in the chain, failed or not (measured). */
  spendCreate(t: FakeToken): void {
    for (const x of this.chain(t)) {
      if (x.spec?.maxSprites === undefined) continue;
      if (x.creates >= x.spec.maxSprites) throw deny('sprite_create_limit');
    }
    for (const x of this.chain(t)) if (x.spec?.maxSprites !== undefined) x.creates++;
  }

  orgOnly(t: FakeToken): void {
    if (this.restricted(t)) throw deny('resource_unspecified');
  }

  mint(t: FakeToken, spec: TokenSpec): { id: string; token: string; expiresAt: string } {
    if (this.chain(t).some((x) => x.spec?.maxSprites !== undefined)) {
      throw new FakeSpritesError(403, { error: 'a token with a create limit cannot mint children: each would get the limit anew' });
    }
    if (this.restricted(t)) throw deny('resource_unspecified');
    // Measured: every key but `*` must name a Sprite that exists (no globs, no prefixes).
    for (const k of Object.keys(spec.sprites ?? {})) if (k !== '*' && !this.sprites.has(k)) throw new FakeSpritesError(400, { error: `unknown sprite "${k}"` });
    if (!Number.isInteger(spec.ttl) || spec.ttl <= 0 || spec.ttl > 365 * 86_400) throw new FakeSpritesError(400, { error: 'ttl must be 1 s to a year' });
    const child = this.addToken(t.id, spec, spec.description);
    return { id: `${t.id}:${child.id}`, token: child.token, expiresAt: new Date(this.now() + spec.ttl * 1000).toISOString() };
  }

  revoke(t: FakeToken, id: string): void {
    this.orgOnly(t);
    const own = id.includes(':') ? id.split(':').at(-1)! : id;
    const target = this.tokens.get(own);
    if (!target) throw new FakeSpritesError(404, { error: 'token not found' });
    target.revoked = true;
  }

  listTokens(t: FakeToken): TokenInfo[] {
    this.orgOnly(t);
    return [...this.tokens.values()]
      .filter((x) => x.parent === null)
      .map((x) => ({ id: x.id, description: x.description, revoked: x.revoked, createdAt: new Date(x.createdAt).toISOString(), lastUsedAt: x.lastUsedAt ? new Date(x.lastUsedAt).toISOString() : null }));
  }

  // ── Sprites ─────────────────────────────────────────────────────────────

  get(name: string): FakeSprite {
    const s = this.sprites.get(name);
    if (!s) throw notFound();
    return s;
  }

  view(s: FakeSprite): Sprite {
    return { name: s.name, status: s.status, labels: [...s.labels], config: { ...s.config }, spendLimitCents: s.spendLimitCents, url: { ...s.url }, publicUrl: s.publicUrl, createdAt: s.createdAt, lastStartAt: s.lastStartAt, lastRunningAt: s.lastRunningAt };
  }

  list(t: FakeToken): Sprite[] {
    const visible = [...this.sprites.values()].filter((s) => {
      try {
        this.check(t, 'read', s.name);
        return true;
      } catch {
        return false;
      }
    });
    return visible.map((s) => this.view(s));
  }

  private blank(name: string): FakeSprite {
    return { name, status: 'running', labels: [], config: {}, spendLimitCents: null, url: { auth: 'sprite', privateAccess: 'admins' }, publicUrl: `https://${name}-${randomBytes(4).toString('hex')}.sprites.app`, createdAt: this.now(), lastStartAt: this.now(), lastRunningAt: null, policy: [], disk: new Map(), tmpfs: new Map(), checkpoints: [], nextCheckpoint: 1, services: new Map([['http', { def: null, running: false }]]), keepAwakeUntil: 0, lastActivity: this.now(), sessions: 0, busy: false };
  }

  /** Measured: no restricted token may create or fork into a name a connection's `name_prefix` covers, whatever its own prefix. */
  private covered(t: FakeToken, name: string): void {
    if (!this.restricted(t)) return;
    if ([...this.connections.values()].some((c) => c.accessPolicy.namePrefix && name.startsWith(c.accessPolicy.namePrefix))) {
      throw new FakeSpritesError(403, { error: 'this token cannot choose a sprite name covered by a grant or access policy' });
    }
  }

  create(t: FakeToken, input: { name: string; labels?: string[]; config?: Sprite['config']; spend_limit?: unknown }): Sprite {
    if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(input.name)) throw new FakeSpritesError(400, { error: 'invalid sprite name' });
    this.check(t, 'create', input.name);
    this.covered(t, input.name);
    if (this.restricted(t) && input.labels && input.labels.length > 0) throw new FakeSpritesError(403, { error: 'this token cannot choose sprite labels' });
    if (this.restricted(t) && input.config && Object.keys(input.config).length > 0) throw new FakeSpritesError(403, { error: "this token cannot update a sprite's provider parameters" });
    if (this.sprites.has(input.name)) throw new FakeSpritesError(409, { error: 'sprite already exists' });
    this.spendCreate(t);
    const s = this.blank(input.name);
    s.labels = [...(input.labels ?? [])];
    s.config = { ...(input.config ?? {}) };
    // `spend_limit` in a create body is dropped (measured), for every token.
    this.sprites.set(s.name, s);
    return this.view(s);
  }

  fork(t: FakeToken, source: string, checkpointId: string, newName: string): Sprite {
    this.check(t, 'fork', source);
    this.check(t, 'create', newName);
    this.covered(t, newName);
    const src = this.get(source);
    const cp = src.checkpoints.find((c) => c.id === checkpointId);
    if (!cp) throw new FakeSpritesError(404, { error: { code: 'checkpoint_not_found', message: 'Checkpoint not found.' } });
    if (this.sprites.has(newName)) throw new FakeSpritesError(409, { error: 'sprite already exists' });
    this.spendCreate(t);
    const s = this.blank(newName);
    Object.assign(s, { status: 'cold' as SpriteStatus, lastStartAt: null, labels: [...src.labels], config: { ...src.config }, policy: src.policy.map((r) => ({ ...r })), disk: new Map(cp.disk), services: copyServices(cp.services) });
    this.sprites.set(newName, s);
    return this.view(s);
  }

  destroy(t: FakeToken, name: string): void {
    this.check(t, 'destroy', name);
    this.get(name);
    this.sprites.delete(name);
  }

  /** Start from any stopped state: a suspend keeps tmpfs and processes; warm and cold have already cleared them. */
  wake(s: FakeSprite): void {
    if (s.status === 'running') return;
    s.status = 'running';
    s.lastStartAt = this.now();
    s.lastActivity = this.now();
    this.notify(s);
  }

  stopNow(s: FakeSprite, mode: 'warm' | 'cold' | 'suspend'): void {
    if (s.status === 'running') s.lastRunningAt = this.now();
    s.status = mode === 'suspend' ? 'suspended' : mode;
    s.keepAwakeUntil = 0;
    s.sessions = 0;
    for (const l of this.plane.links) if (l.open && (l.source === s.name || l.target === s.name)) this.plane.closeLink(l);
    if (mode !== 'suspend') s.tmpfs.clear();
    for (const svc of s.services.values()) svc.running = false;
    this.notify(s);
  }

  keepAwake(t: FakeToken, name: string, ms: number): { until: number } {
    this.check(t, 'start', name);
    const s = this.get(name);
    this.wake(s);
    s.keepAwakeUntil = this.now() + Math.min(Math.max(0, ms), MAX_HOLD_MS);
    return { until: s.keepAwakeUntil };
  }

  exec(t: FakeToken, name: string, argv: string[], user: string): ExecResult {
    this.check(t, 'exec', name);
    // Measured: any argument over 8,192 bytes is refused (`invalid_argv`, SP-e).
    if (argv.some((a) => Buffer.byteLength(a) > EXEC_ARG_MAX)) throw new FakeSpritesError(400, { error: { code: 'invalid_argv', message: 'Invalid argv.' } });
    const s = this.get(name);
    this.wake(s);
    s.lastActivity = this.now();
    for (const h of this.execHandlers) {
      const r = h(s, argv, user);
      if (r) return r;
    }
    return { exitCode: 127, stdout: '', stderr: `${argv[0]}: not found` };
  }

  writeFile(t: FakeToken, name: string, path: string, data: string): void {
    this.check(t, 'fs', name);
    const s = this.get(name);
    this.wake(s); // measured: "Starts a stopped Sprite"
    this.writes.push({ sprite: name, path, data });
    (path.startsWith('/run/') || path.startsWith('/dev/shm/') ? s.tmpfs : s.disk).set(path, data);
  }

  setPolicy(t: FakeToken, name: string, rules: NetworkRule[]): void {
    this.check(t, 'update', name);
    rules.forEach((r, i) => {
      // Measured: private, link-local and 6PN addresses get 400 `invalid_policy_address`.
      if ('address' in r && /^(10\.|127\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.|192\.168\.|0\.|fd|fc|fe80|::1)/i.test(r.address)) throw new FakeSpritesError(400, { error: 'invalid_policy_address', rule: i });
      if ('domain' in r && !/^(\*|(\*\.)?[a-z0-9.-]+)$/.test(r.domain)) throw new FakeSpritesError(400, { error: 'invalid_policy_domain', rule: i });
    });
    this.get(name).policy = rules.map((r) => ({ ...r }));
  }

  checkpoint(t: FakeToken, name: string, comment?: string): SpriteCheckpoint {
    this.check(t, 'checkpoint', name);
    const s = this.get(name);
    this.wake(s);
    const cp = { id: `v${s.nextCheckpoint++}`, createdAt: this.now(), comment, disk: new Map(s.disk), services: copyServices(s.services) };
    s.checkpoints.push(cp);
    return { id: cp.id, createdAt: cp.createdAt, comment };
  }

  async deleteCheckpoint(t: FakeToken, name: string, id: string): Promise<void> {
    this.check(t, 'checkpoint', name);
    const s = this.get(name);
    if (s.busy) throw new FakeSpritesError(409, { error: 'sprite_operation_in_progress' });
    if (!s.checkpoints.some((c) => c.id === id)) throw new FakeSpritesError(404, { error: { code: 'checkpoint_not_found' } });
    s.busy = true;
    try {
      this.wake(s); // measured on a cold Sprite: 204, and it is running afterwards
      await new Promise((r) => setTimeout(r, this.deleteMs));
      s.checkpoints = s.checkpoints.filter((c) => c.id !== id);
    } finally {
      s.busy = false;
    }
  }

  restore(t: FakeToken, name: string, id: string): void {
    // Measured: a restricted token holding `restore` still gets a bare 403; the org login's restore works.
    if (this.restricted(t)) throw new FakeSpritesError(403, { error: { code: 'forbidden', message: 'Forbidden.' } });
    const s = this.get(name);
    const cp = s.checkpoints.find((c) => c.id === id);
    if (!cp) throw new FakeSpritesError(404, { error: { code: 'checkpoint_not_found' } });
    s.disk = new Map(cp.disk);
    s.services = copyServices(cp.services);
    s.tmpfs.clear();
    this.wake(s);
  }

  update(t: FakeToken, name: string, patch: { labels?: string[]; config?: Sprite['config']; spend_limit?: { amount_cents: number } | null; url_settings?: { auth?: string; private_access?: string; services?: Record<string, { auth?: string }> } }): Sprite {
    this.check(t, 'update', name);
    const s = this.get(name);
    // Measured on the real API (SP-e fixture run 1): a spend limit goes alone.
    if (patch.spend_limit !== undefined && (patch.labels || patch.config || patch.url_settings)) throw new FakeSpritesError(400, { error: { code: 'spend_limit_cannot_be_combined_with_other_fields', message: 'spend_limit cannot be combined with other Sprite update fields' } });
    if (patch.url_settings) {
      if (this.restricted(t)) throw deny('resource_unspecified');
      // Measured: only HTTP services can be public (400 `public_service_not_http`).
      for (const [svc, v] of Object.entries(patch.url_settings.services ?? {})) {
        if (v.auth === 'public' && s.services.get(svc)?.def?.endpoint?.protocol === 'tcp') throw new FakeSpritesError(400, { error: { code: 'public_service_not_http', message: 'Only HTTP services can be public.' } });
      }
      s.url = { auth: patch.url_settings.auth ?? s.url.auth, privateAccess: patch.url_settings.private_access ?? s.url.privateAccess };
    }
    if (patch.labels && this.restricted(t)) throw new FakeSpritesError(403, { error: 'this token cannot choose sprite labels' });
    if (patch.config && this.restricted(t)) throw new FakeSpritesError(403, { error: "this token cannot update a sprite's provider parameters" });
    if (patch.spend_limit !== undefined && this.restricted(t)) throw deny('resource_unspecified');
    if (patch.labels) s.labels = [...patch.labels];
    if (patch.config) s.config = { ...s.config, ...patch.config };
    if (patch.spend_limit !== undefined) s.spendLimitCents = patch.spend_limit?.amount_cents ?? null;
    return this.view(s);
  }

  /** The platform policy's verdict for a name: the first domain rule that matches, or open when there are no rules. */
  allowsHost(name: string, host: string): boolean {
    const rules = this.get(name).policy.filter((r) => 'domain' in r || 'include' in r);
    if (rules.length === 0) return true;
    // In order, first match: a preset (`include`) allows its hosts; a domain rule allows or denies.
    for (const r of rules) {
      if ('include' in r) {
        if ((POLICY_PRESETS[r.include] ?? []).includes(host)) return true;
        continue;
      }
      const d = (r as { domain: string }).domain;
      if (d === '*' || d === host || (d.startsWith('*.') && host.endsWith(d.slice(1)))) return (r as { action: string }).action === 'allow';
    }
    return false;
  }

  /** Services, grants and links (§21.24): fake-sprites-plane.ts. */
  readonly plane: FakeServicePlane = new FakeServicePlane(this);

  /** Advance the clock; idle Sprites go to sleep 30 s after the last hold, session or exec. */
  tick(ms: number): void {
    this.clock += ms;
    for (const s of this.sprites.values()) {
      if (s.status === 'running') {
        const u = this.usage.get(s.name) ?? { cpuSec: 0, memoryByteSec: 0, writes: 0, at: 0 };
        const sec = ms / 1000;
        Object.assign(u, { cpuSec: u.cpuSec + sec * IDLE_RATES.cpuPerSec, memoryByteSec: u.memoryByteSec + sec * IDLE_RATES.memoryBytes, writes: u.writes + sec * IDLE_RATES.writesPerSec, at: this.now() });
        this.usage.set(s.name, u);
      }
      // `auto_idle: false` (the host Sprite, §21.24) keeps it running until it is stopped.
      if (s.status !== 'running' || s.config.autoIdle === false || s.sessions > 0 || s.keepAwakeUntil > this.now()) continue;
      if (this.now() - Math.max(s.lastActivity, s.keepAwakeUntil) < IDLE_MS) continue;
      this.stopNow(s, s.config.autoIdle === 'warm' ? 'warm' : 'suspend');
    }
  }
}
