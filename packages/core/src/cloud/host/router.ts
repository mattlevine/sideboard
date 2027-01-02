import https from 'node:https';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { AddressInfo } from 'node:net';
import { TLSSocket } from 'node:tls';
import { WebSocketServer } from 'ws';
import type { EnvDelivery } from '../env-files/wire.js';
import type { GitIdentity } from '../mirror-wire.js';
import type { ResolvedMcpServer } from '../../store/mcp-servers.js';
import { TokenBuckets } from '../../mcp/http/rate-limit.js';
import { identityCertificate, peerIdentityKey } from '../identity-tls.js';
import { ControlConnection } from './control-connection.js';
import type { Admission } from './host-admission.js';
import { LaunchBearers, machineTokenHash } from './launch-bearers.js';
import { RefusalLog } from './refusal-log.js';
import {
  isGithubHost,
  connectionServiceOf,
  isVendorHost,
  MACHINE_AUTH_SCHEME,
  MACHINE_HEADER,
  ROUTER_PORT,
  ROUTES,
  type LaunchBinding,
  type LaunchEnvRequest,
  type LaunchEnvResponse,
} from '../workspace/wire.js';

export { ControlConnection };

/**
 * The router on 8791 (docs/system/self-hosted-cloud.md §2.4, T9). The cloud
 * host's only listener, on the private network: TLS with the identity key,
 * and a fixed route table (workspace/wire.ts). Every request is bound to one
 * machine, workspace and project by its machine token; every refusal is
 * audited. It stores no workspace data: there is no git, file or blob route.
 *
 * `/mcp/…` goes to the cloud host's broker (`host.mcp.handle`, mcp-broker.ts)
 * once the router has checked the machine token and the source address. The
 * broker gets the connection's workspace, the request with `Authorization`
 * unchanged (the launch MCP bearer is the broker's to check) and the machine
 * header removed, and an unread, streaming body; it asks admission itself.
 *
 * S4's GitHub proxy (github/proxy.ts) is mounted with
 * {@link WorkspaceRouter.mount}('github', …) for `/inject/github.com/…` and
 * `/inject/api.github.com/…`: the router checks the machine and admission,
 * and the proxy reads the request's own `Authorization` (a launch
 * placeholder, or nothing for an anonymous read). Once an automation run is
 * opened on a host that runs automations, `automation` is mounted for the
 * vendor hosts (automation-inject.ts), which gets their path as written and
 * judges both it and admission itself. A host that lists `connections` mounts
 * `connections` for every name of those vendors' APIs on every other machine
 * (connection-inject.ts). A host that runs prompt automations mounts `run`
 * for those names on their workspaces' machines, and no other route serves
 * them there (host-prompt-automation-keys.ts). Any other `/inject/` host needs the
 * launch bearer, and gets the request with both credentials removed.
 */

/** A machine the cloud host created, as the router needs it. */
export type MachineRecord = {
  machineId: string;
  workspaceId: string;
  project: string;
  /** The machine's private address from the Machines API, when known: a second factor only. */
  address?: string | null;
  /**
   * Sprites (§21.3, §21.4): the boot's Ed25519 key, pinned through the exec
   * API. When present (even `null`, not yet pinned or forgotten at a stop), a
   * machine token counts only on a TLS channel whose client key equals it.
   * Absent for Machines, whose second factor is the address.
   */
  bootKey?: string | null;
  /** An automation's machine for one run: its vendors' route only (host-automation-machines.ts). */
  automation?: boolean;
  /** A prompt automation's workspace: the vendors' names are its own route's (`run`), never a connected account's. */
  run?: boolean;
};

export type ProxiedHandler = (req: IncomingMessage, res: ServerResponse, ctx: { binding: LaunchBinding; machine: MachineRecord; path: string }) => void;

export type GithubHandler = (req: IncomingMessage, res: ServerResponse, ctx: { machine: MachineRecord; path: string }) => void;


/** What one launch is handed, when it is not refused. */
export type LaunchRelease = { env: Record<string, string>; released: string[]; mcpServers: ResolvedMcpServer[]; envFiles?: EnvDelivery; gitIdentity?: GitIdentity; connections?: string[] };

export interface RouterHost {
  readonly identity: { secretKey: string; publicKey: string };
  now(): number;
  audit(event: string, data: Record<string, string | number | boolean | null | string[]>): void;
  /** Told of every refusal, also one the audit budget leaves unwritten. */
  refused?(event: string, data: Record<string, string | number | boolean | null | string[]>): void;
  /** §19.1 R4: `workspace-launch` for launch env and proxied routes; the control channel is always allowed so a held host can still stop machines. */
  admission(kind: string): Admission;
  /** Look a machine up by the hash of its token. */
  machineByTokenHash(tokenHash: string): MachineRecord | null;
  /** What this launch may have (§2.5 per-project release), and its MCP servers. The router has already made the launch id. */
  releaseLaunchEnv(machine: MachineRecord, req: LaunchEnvRequest, launchId: string): Promise<LaunchRelease | { refused: string }>;
  /** Every `/mcp/` request, after the machine checks (S3's broker). */
  mcpHandle(req: IncomingMessage, res: ServerResponse, ctx: { workspace: string; machine: MachineRecord }): void | Promise<void>;
  /** A workspace host connected (or reconnected) its control channel. */
  onControl?(conn: ControlConnection): void;
}

const MAX_JSON = 64 * 1024;
const JSON_MS = 30_000;
/** How long a request may take to arrive: a large `git push` through the GitHub proxy. */
const REQUEST_MS = 15 * 60_000;
const MAX_AUDIT_EVENTS = 50;
/**
 * The records one machine may add to the audit log: a burst of 2,000, then 60 a second. Past it the
 * router answers 429, and the machine's proxy holds what it can and counts the rest (egress-audit.ts).
 * At this rate a full proxy queue of typical records drains within the default 15-minute idle stop,
 * which would lose what is left. It slows the log's growth; it does not bound its total.
 */
const AUDIT_BURST = 2000;
const AUDIT_PER_MINUTE = 60 * 60;
const AUDIT_EVENT = /^[a-z][a-z0-9-]{0,39}$/;

function normalizeAddress(addr: string | undefined | null): string {
  return (addr ?? '').replace(/^::ffff:/, '').toLowerCase();
}

function machineToken(req: IncomingMessage, scheme: 'authorization' | 'header'): string {
  if (scheme === 'header') {
    const raw = req.headers[MACHINE_HEADER];
    return typeof raw === 'string' ? raw.trim() : '';
  }
  const m = new RegExp(`^${MACHINE_AUTH_SCHEME}\\s+(\\S+)$`, 'i').exec(req.headers.authorization?.trim() ?? '');
  return m?.[1] ?? '';
}

function bearerOf(req: IncomingMessage): string {
  return /^Bearer\s+(\S+)$/i.exec(req.headers.authorization?.trim() ?? '')?.[1] ?? '';
}

function readJson(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const timer = setTimeout(() => {
      reject(new Error('too slow'));
      req.destroy();
    }, JSON_MS);
    req.on('close', () => clearTimeout(timer));
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_JSON) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      clearTimeout(timer);
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'));
      } catch {
        reject(new Error('not JSON'));
      }
    });
    req.on('error', reject);
  });
}

function send(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

export class WorkspaceRouter {
  readonly bearers: LaunchBearers;
  private server: https.Server | null = null;
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });
  private readonly mounts: { inject?: ProxiedHandler; githubIssues?: ProxiedHandler; github?: GithubHandler; automation?: GithubHandler; connections?: GithubHandler; run?: GithubHandler } = {};
  private readonly controls = new Map<string, ControlConnection>();
  /** Sockets an upgrade took over: the HTTP server no longer tracks them, so close() ends them itself. */
  private readonly upgraded = new Set<Duplex>();
  private readonly auditBudget = new TokenBuckets(AUDIT_PER_MINUTE, AUDIT_BURST);
  /** Refusals go to the audit log through this, here, in the broker and in the GitHub proxy (refusal-log.ts). */
  readonly refusals: RefusalLog;

  constructor(private readonly host: RouterHost) {
    this.bearers = new LaunchBearers(() => host.now());
    this.refusals = new RefusalLog((event, data) => host.audit(event, data), () => host.now(), (event, data) => host.refused?.(event, data));
  }

  /** S4 mounts `github`. A route with nothing mounted authenticates, then answers 503. (`mcp` is the host's broker.) */
  mount(route: 'inject' | 'githubIssues', handler: ProxiedHandler): void;
  mount(route: 'github' | 'automation' | 'connections' | 'run', handler: GithubHandler): void;
  mount(route: 'inject' | 'githubIssues' | 'github' | 'automation' | 'connections' | 'run', handler: ProxiedHandler | GithubHandler): void {
    if (route === 'githubIssues') this.mounts.githubIssues = handler as ProxiedHandler;
    else if (route === 'run') this.mounts.run = handler as GithubHandler;
    else if (route === 'connections') this.mounts.connections = handler as GithubHandler;
    else if (route === 'github') this.mounts.github = handler as GithubHandler;
    else if (route === 'automation') this.mounts.automation = handler as GithubHandler;
    else this.mounts.inject = handler as ProxiedHandler;
  }

  /** The route table the server dispatches on (S2 check 12 compares it with §2.4's list). */
  routeTable(): { method: string; path: string; mounted: boolean }[] {
    return [
      { method: 'GET', path: ROUTES.control, mounted: true },
      { method: 'POST', path: ROUTES.launchEnv, mounted: true },
      { method: 'POST', path: ROUTES.audit, mounted: true },
      { method: 'POST', path: ROUTES.githubIssues, mounted: Boolean(this.mounts.githubIssues) },
      { method: '*', path: `${ROUTES.mcp}*`, mounted: true },
      { method: '*', path: `${ROUTES.inject}*`, mounted: Boolean(this.mounts.inject || this.mounts.github || this.mounts.automation || this.mounts.connections || this.mounts.run) },
    ];
  }

  control(machineId: string): ControlConnection | null {
    const c = this.controls.get(machineId);
    return c && !c.closed ? c : null;
  }

  connectedMachines(): string[] {
    return [...this.controls.entries()].filter(([, c]) => !c.closed).map(([id]) => id);
  }

  /**
   * `handshakeTimeoutMs`: on Sprites (§21.24) the link is a grant service, and an open connection keeps the
   * workspace awake, so a peer that never finishes TLS is dropped after this long (Node's default is 120 s).
   */
  listen(opts: { port?: number; host?: string; handshakeTimeoutMs?: number } = {}): Promise<{ port: number }> {
    const { cert, key } = identityCertificate(this.host.identity.secretKey);
    // A client certificate is asked for, never required here: Sprites workspaces present their boot key; Machines present none.
    const server = https.createServer(
      { cert, key, minVersion: 'TLSv1.3', requestTimeout: REQUEST_MS, requestCert: true, rejectUnauthorized: false, ...(opts.handshakeTimeoutMs ? { handshakeTimeout: opts.handshakeTimeoutMs } : {}) },
      (req, res) => void this.onRequest(req, res),
    );
    server.on('upgrade', (req, socket, head) => this.onUpgrade(req, socket, head));
    server.on('tlsClientError', () => {
      // A peer that refused our key (a pin mismatch) or spoke something else. Nothing was sent to it.
    });
    this.server = server;
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(opts.port ?? ROUTER_PORT, opts.host ?? '::', () => resolve({ port: (server.address() as AddressInfo).port }));
    });
  }

  async close(): Promise<void> {
    this.refusals.close();
    for (const c of this.controls.values()) c.close('router stopping');
    this.bearers.endAll('router stopping');
    const server = this.server;
    this.server = null;
    if (!server) return;
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections?.();
    for (const s of this.upgraded) s.destroy();
    this.upgraded.clear();
    await closed;
  }

  /** Held to the machine's budget, or before it is known the peer's. */
  private refuse(res: ServerResponse | null, status: number, reason: string, data: Record<string, string | number | boolean | null> = {}, peer = res?.req.socket.remoteAddress): void {
    const source = typeof data.machine === 'string' ? data.machine : `peer:${normalizeAddress(peer)}`;
    this.refusals.record(source, 'router-refused', { status, reason, ...data });
    if (res) send(res, status, { error: reason });
  }

  /** The machine a request is bound to, after the token and the address check. */
  private authenticate(req: IncomingMessage, scheme: 'authorization' | 'header', vendor = false): MachineRecord | { status: number; reason: string } {
    const token = machineToken(req, scheme);
    if (!token) return { status: 401, reason: 'no machine token' };
    const machine = this.host.machineByTokenHash(machineTokenHash(token));
    if (!machine) return { status: 401, reason: 'unknown machine token' };
    if (machine.address && normalizeAddress(machine.address) !== normalizeAddress(req.socket.remoteAddress)) {
      return { status: 401, reason: 'source address is not this machine’s' };
    }
    if (machine.bootKey !== undefined) {
      // Sprites share one egress address, so the channel's key is the binding: B's token over A's key is refused (§21.3).
      const presented = req.socket instanceof TLSSocket ? peerIdentityKey(req.socket) : null;
      if (!machine.bootKey || presented !== machine.bootKey) return { status: 401, reason: 'channel key is not this machine’s' };
    }
    if (machine.automation && !vendor) return { status: 401, reason: 'an automation’s machine reaches its vendors only' };
    return machine;
  }

  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'https://router.invalid');
    const path = url.pathname;
    // A vendor host's request goes on as written, so one that would be a 404 here is still counted against its run.
    const raw = (req.url ?? '/').split('?')[0]!;
    const named = raw.startsWith(ROUTES.inject) ? raw.slice(ROUTES.inject.length).split('/')[0]! : '';
    if ((this.mounts.automation && isVendorHost(named)) || ((this.mounts.connections || this.mounts.run) && connectionServiceOf(named))) {
      return this.onVendor(req, res, raw.slice(ROUTES.inject.length));
    }
    const route = path === ROUTES.launchEnv ? 'launch-env' : path === ROUTES.audit ? 'audit' : path === ROUTES.githubIssues ? 'github-issues' : path.startsWith(ROUTES.mcp) ? 'mcp' : path.startsWith(ROUTES.inject) ? 'inject' : null;
    // `..` and friends are resolved away above: a path that was rewritten is not the path that was sent.
    if (route && raw !== path) {
      this.refuse(res, 404, 'no such route', { method: req.method ?? '', path: path.slice(0, 200) });
      req.resume();
      return;
    }
    if (!route) {
      // Not on §2.4's list: a git ref, a file, a blob, anything else. Nothing to read or write here.
      this.refuse(res, 404, 'no such route', { method: req.method ?? '', path: path.slice(0, 200) });
      req.resume();
      return;
    }
    if (route !== 'mcp' && route !== 'inject' && req.method !== 'POST') {
      this.refuse(res, 405, 'method not allowed', { path });
      req.resume();
      return;
    }
    // Where `Authorization` is a launch's own credential, the machine token travels beside it.
    const machine = this.authenticate(req, route === 'launch-env' || route === 'audit' ? 'authorization' : 'header');
    if ('status' in machine) {
      this.refuse(res, machine.status, machine.reason, { route });
      req.resume();
      return;
    }
    if (route === 'audit') return this.onAudit(req, res, machine);
    if (route === 'mcp') return this.onMcp(req, res, machine);
    const admitted = this.host.admission('workspace-launch');
    if (!admitted.allow) {
      this.refuse(null, 503, admitted.reason, { route, machine: machine.machineId });
      res.setHeader('retry-after', String(admitted.retryAfter ?? 30));
      send(res, 503, { error: admitted.reason });
      req.resume();
      return;
    }
    if (route === 'launch-env') return this.onLaunchEnv(req, res, machine);
    const target = path.slice(ROUTES.inject.length);
    if (this.mounts.github && isGithubHost(target.split('/')[0]!)) {
      delete req.headers[MACHINE_HEADER];
      this.mounts.github(req, res, { machine, path: target });
      return;
    }
    const binding = this.bearers.resolve(bearerOf(req), machine.machineId);
    if (!binding) {
      this.refuse(res, 401, 'no live launch bearer for this machine', { route, machine: machine.machineId, workspace: machine.workspaceId });
      req.resume();
      return;
    }
    const handler = route === 'inject' ? this.mounts.inject : this.mounts.githubIssues;
    if (!handler) {
      this.refuse(res, 503, `${route} is not served by this release`, { route, machine: machine.machineId });
      req.resume();
      return;
    }
    // Neither credential travels further than the router.
    delete req.headers.authorization;
    delete req.headers[MACHINE_HEADER];
    handler(req, res, { binding, machine, path: target });
  }

  /**
   * The vendor hosts, chosen by the kind of machine: an automation's has its own rules. The machine
   * checks only: each handler judges admission itself, so a held host's refusal counts against the run.
   */
  private onVendor(req: IncomingMessage, res: ServerResponse, target: string): void {
    const machine = this.authenticate(req, 'header', true);
    if ('status' in machine) {
      this.refuse(res, machine.status, machine.reason, { route: 'inject' });
      req.resume();
      return;
    }
    delete req.headers[MACHINE_HEADER];
    const connections = machine.automation ? undefined : this.mounts.connections;
    const handler = machine.run ? this.mounts.run : (connections ?? this.mounts.automation);
    if (handler) return handler(req, res, { machine, path: target });
    this.refuse(res, 503, 'inject is not served by this release', { route: 'inject', machine: machine.machineId });
    req.resume();
  }

  /** The broker's: the bearer, admission (S3's `mcp`), the body (streamed, its own cap) and the response (SSE allowed). */
  private async onMcp(req: IncomingMessage, res: ServerResponse, machine: MachineRecord): Promise<void> {
    // Our own credential stops here; the launch MCP bearer goes on unchanged.
    delete req.headers[MACHINE_HEADER];
    try {
      await this.host.mcpHandle(req, res, { workspace: machine.workspaceId, machine });
    } catch (err) {
      this.refusals.record(machine.machineId, 'mcp-error', { machine: machine.machineId, workspace: machine.workspaceId, error: (err as Error).message.slice(0, 200) });
      if (!res.headersSent) send(res, 500, { error: 'mcp broker failed' });
      else res.destroy();
    }
  }

  private async onAudit(req: IncomingMessage, res: ServerResponse, machine: MachineRecord): Promise<void> {
    let body: unknown;
    try {
      body = await readJson(req);
    } catch (err) {
      return this.refuse(res, 400, (err as Error).message, { route: 'audit', machine: machine.machineId });
    }
    const events = Array.isArray((body as { events?: unknown })?.events) ? (body as { events: unknown[] }).events : null;
    if (!events || events.length > MAX_AUDIT_EVENTS) return this.refuse(res, 400, 'events must be a list of at most 50', { route: 'audit', machine: machine.machineId });
    const wait = this.auditBudget.take(machine.machineId, this.host.now(), events.length);
    if (wait > 0) {
      // Not audited: a flood must not grow the log through its own refusals. The proxy retries the batch.
      res.setHeader('retry-after', String(wait));
      return send(res, 429, { error: 'audit rate limit' });
    }
    let accepted = 0;
    for (const raw of events) {
      const e = raw as { event?: unknown; data?: unknown };
      if (typeof e?.event !== 'string' || !AUDIT_EVENT.test(e.event)) continue;
      const data: Record<string, string | number | boolean | null> = {};
      for (const [k, v] of Object.entries((e.data && typeof e.data === 'object' ? e.data : {}) as Record<string, unknown>).slice(0, 12)) {
        if (!/^[a-zA-Z][a-zA-Z0-9]{0,30}$/.test(k) || k === 'machine' || k === 'workspace') continue;
        if (typeof v === 'string') data[k] = v.slice(0, 300);
        else if ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean' || v === null) data[k] = v;
      }
      // Append-only, and tagged by the connection, never by what the machine claims.
      this.host.audit(`ws-${e.event}`.slice(0, 48), { ...data, machine: machine.machineId, workspace: machine.workspaceId });
      accepted++;
    }
    send(res, 200, { accepted });
  }

  private async onLaunchEnv(req: IncomingMessage, res: ServerResponse, machine: MachineRecord): Promise<void> {
    let body: LaunchEnvRequest;
    try {
      body = (await readJson(req)) as LaunchEnvRequest;
    } catch (err) {
      return this.refuse(res, 400, (err as Error).message, { route: 'launch-env', machine: machine.machineId });
    }
    if (!body || typeof body !== 'object' || typeof body.chatId !== 'string' || typeof body.harness !== 'string') {
      return this.refuse(res, 400, 'malformed launch request', { route: 'launch-env', machine: machine.machineId });
    }
    // T9: a connection asks only for its own workspace's env.
    if (body.workspaceId !== machine.workspaceId) {
      return this.refuse(res, 403, 'not this machine’s workspace', { route: 'launch-env', machine: machine.machineId, workspace: machine.workspaceId, asked: String(body.workspaceId).slice(0, 80) });
    }
    const { bearer, binding } = this.bearers.issue({ machineId: machine.machineId, workspaceId: machine.workspaceId, project: machine.project });
    const release = await this.host.releaseLaunchEnv(machine, body, binding.launchId);
    if ('refused' in release) {
      this.bearers.endLaunch(binding.launchId, 'refused');
      return this.refuse(res, 403, release.refused, { route: 'launch-env', machine: machine.machineId, workspace: machine.workspaceId });
    }
    this.host.audit('launch-env-released', { machine: machine.machineId, workspace: machine.workspaceId, project: machine.project, launch: binding.launchId, names: release.released, mcp: release.mcpServers.map((s) => s.id) });
    const out: LaunchEnvResponse = { launchId: binding.launchId, env: release.env, released: release.released, bearer, mcpServers: release.mcpServers, ...(release.envFiles ? { envFiles: release.envFiles } : {}), ...(release.gitIdentity ? { gitIdentity: release.gitIdentity } : {}), ...(release.connections ? { connections: release.connections } : {}) };
    send(res, 200, out as unknown as Record<string, unknown>);
  }

  private onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): void {
    this.upgraded.add(socket);
    socket.once('close', () => this.upgraded.delete(socket));
    const path = new URL(req.url ?? '/', 'https://router.invalid').pathname;
    const reject = (status: number, reason: string, data: Record<string, string | number | boolean | null> = {}) => {
      this.refuse(null, status, reason, { route: 'control', ...data }, req.socket.remoteAddress);
      socket.end(`HTTP/1.1 ${status} ${status === 404 ? 'Not Found' : 'Unauthorized'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    };
    if (path !== ROUTES.control) return reject(404, 'no such route', { path: path.slice(0, 200) });
    const machine = this.authenticate(req, 'authorization');
    if ('status' in machine) return reject(machine.status, machine.reason);
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const prior = this.controls.get(machine.machineId);
      const conn = new ControlConnection(machine, ws);
      this.controls.set(machine.machineId, conn);
      prior?.close('replaced by a new connection');
      conn.onClose(() => {
        if (this.controls.get(machine.machineId) === conn) {
          this.controls.delete(machine.machineId);
          this.bearers.endMachine(machine.machineId);
        }
      });
      this.host.audit('control-connected', { machine: machine.machineId, workspace: machine.workspaceId });
      this.host.onControl?.(conn);
    });
  }
}
