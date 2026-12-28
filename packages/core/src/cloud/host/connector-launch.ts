import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import type { EdgeSessionResponse } from '../../relay/edge-http.js';
import { issueEdgeCertificate, type IssueEdgeCertificate } from '../../mcp/http/edge-connector.js';
import type { EdgeSessionView } from '../../mcp/http/connector-ipc.js';
import { writePrivateFile } from '../../store/private-file.js';
import { encodeIpcFrame, IpcFrameReader, parseChildMessage, type ConnectorServingState, type HostToChild } from '../connector/ipc.js';
import type { CloudHost } from './cloud-host.js';
import { connectorTarget } from './host-admission.js';

/**
 * The connector child's production launcher and its lifecycle on the cloud
 * host (docs/system/self-hosted-cloud.md §17.1, §19.1 R4). Provider-agnostic:
 * the only network it needs is outbound (the relay for the edge session and
 * ACME DNS-01, and the edge tunnel the child dials), so it runs the same on a
 * Fly Machine host and a Sprite host.
 *
 * - **Edge session:** the host presents its cloud device id and host secret to
 *   `/mcp-edge/session` (S3b-a) and gets its `m-…` name, a 10-minute tunnel
 *   credential for that name only, and a DNS credential. The tunnel credential
 *   goes to the child; the DNS credential never does.
 * - **Certificate:** the host runs ACME DNS-01 through the relay
 *   (`issueEdgeCertificate`). The account key and the issued key live in the
 *   host's data directory; the child receives only the certificate and its key.
 * - **Lifecycle:** `connectorTarget()` from the host's state, Assistants, and
 *   whether the child is ready: started in hold or serving (the host answers
 *   503 in hold), stopped when locked or stopped. A Lock closes it at once.
 * - **Launch:** `isolated` (production) runs `sudo -n -C 4` with one fixed,
 *   root-owned script that gives the child its own uid, mount and pid
 *   namespaces, a read-only root, no `/data`, no `/.fly`, a minimal `/dev`,
 *   `no_new_privs`, and an environment of `PATH` and `CONNECTOR_IPC_FD` only.
 *   `direct` (tests, and a Mac running the e2e) spawns Node with that same
 *   environment and descriptors but no isolation; serve-cloud.ts allows it only
 *   with test hooks on. Without a launcher the connector does not start.
 */

export const CONNECTOR_LAUNCH_SCRIPT = '/usr/local/bin/sideboard-connector-launch';
const EDGE_REFRESH_LEAD_MS = 3 * 60 * 1000;
const RETRY_MS = 30_000;
const RESTART_WINDOW_MS = 5 * 60 * 1000;
/** Renewal retries while the current certificate still works: 1, 5, 15, 30, 60 and 120 minutes. */
export const RENEW_RETRY_MS = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000, 60 * 60_000, 120 * 60_000];
const MAX_RESTARTS = 3;

export type ConnectorLauncher = { mode: 'isolated' | 'direct'; launch(): ChildProcess };

/** The child as uid `connector` in its own namespaces (apps/cloud-host/connector-launch.sh). fd 3 is the IPC socket. */
export function isolatedLauncher(script = CONNECTOR_LAUNCH_SCRIPT): ConnectorLauncher {
  return {
    mode: 'isolated',
    // No stderr: the IPC socket is the child's only channel to the host (it reports errors in `stats`).
    launch: () => spawn('sudo', ['-n', '-C', '4', script], { env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin' }, stdio: ['ignore', 'ignore', 'ignore', 'pipe'] }),
  };
}

/** Tests and the local e2e: the same environment, plus stderr for debugging; no isolation. */
export function directLauncher(entry: string, node = process.execPath): ConnectorLauncher {
  return {
    mode: 'direct',
    launch: () => spawn(node, [entry], { env: { PATH: process.env.PATH ?? '/usr/bin:/bin', CONNECTOR_IPC_FD: '3' }, stdio: ['ignore', 'ignore', 'pipe', 'pipe'] }),
  };
}

export type ConnectorRunnerStatus = { state: 'off' | 'starting' | 'certificate' | 'serving' | 'error'; url: string | null; error: string | null; tunnel: string | null };

export type ConnectorRunnerOptions = {
  launcher: ConnectorLauncher;
  /** The relay's HTTP origin (from the host's relay URL). */
  relayOrigin: string;
  /** Default: POST `/mcp-edge/session` with the host's device id and host secret. */
  edgeSession?: () => Promise<EdgeSessionView>;
  issue?: IssueEdgeCertificate;
  /** Renewal retry waits (default RENEW_RETRY_MS; tests shorten them). */
  renewRetryMs?: readonly number[];
  /** How often the runner looks at the host's state (hold, serving, locked). */
  pollMs?: number;
  log?: (line: string) => void;
};

type CertFiles = { key: string; cert: string; renewAt: number };

function certFiles(key: string, cert: string): CertFiles {
  const x509 = new X509Certificate(cert);
  const from = Date.parse(x509.validFrom);
  return { key, cert, renewAt: from + ((Date.parse(x509.validTo) - from) * 2) / 3 };
}

export class ConnectorRunner {
  private child: ChildProcess | null = null;
  private ipc: Duplex | null = null;
  private session: EdgeSessionView | null = null;
  private cert: CertFiles | null = null;
  private sentState: ConnectorServingState | null = null;
  private timers: NodeJS.Timeout[] = [];
  private poll: NodeJS.Timeout | null = null;
  private restarts: number[] = [];
  private generation = 0;
  private starting = false;
  /** Stopped too often in a short time: stays down until Assistants is turned off and on, or the host restarts. */
  private failed = false;
  /** Resolves when the last stopped child has exited (its tunnel socket died with it). */
  private exiting: Promise<void> | null = null;
  /** The last start's R3 check; a failed one stops the child until the next try (begin re-checks). */
  private featureOk = true;
  status: ConnectorRunnerStatus = { state: 'off', url: null, error: null, tunnel: null };
  private readonly log: (line: string) => void;
  private readonly dir: string;

  constructor(
    private readonly host: CloudHost,
    private readonly opts: ConnectorRunnerOptions,
  ) {
    this.log = opts.log ?? (() => {});
    this.dir = join(host.store.dir, 'connector-acme');
    host.connector.onChange = () => this.sync();
    // Lock waits (bounded) for the child to exit before the host says "tunnel closed" (security review of #627).
    host.connector.closeTunnel = (ms) => this.closed(ms);
    host.connector.runnerStatus = () => ({ state: this.status.state, error: this.status.error, tunnel: this.status.tunnel });
  }

  /** The child is gone, so its tunnel is closed. True when no child ran; false if it has not exited within `ms`. */
  closed(ms: number): Promise<boolean> {
    if (this.child) this.stopChild('stopped');
    const exiting = this.exiting;
    if (!exiting) return Promise.resolve(true);
    return new Promise((resolve) => {
      const t = setTimeout(() => resolve(false), ms);
      t.unref?.();
      void exiting.then(() => {
        clearTimeout(t);
        resolve(true);
      });
    });
  }

  start(): void {
    this.sync();
    this.poll = setInterval(() => this.sync(), this.opts.pollMs ?? 1000);
    this.poll.unref?.();
  }

  close(): void {
    if (this.poll) clearInterval(this.poll);
    this.poll = null;
    this.stopChild('stopped');
  }

  get childPid(): number | undefined {
    return this.child?.pid;
  }

  /** Match the child to the host's state. Synchronous for Lock and off: the tunnel closes before this returns. */
  sync(): void {
    const target = connectorTarget(this.host.hostState, { assistantsOn: this.host.connector.on, featureOk: this.featureOk, childReady: Boolean(this.child && this.cert && this.session) });
    if (target === 'off' || target === 'stopped') {
      if (this.child || this.starting) this.stopChild(target === 'stopped' ? 'stopped' : 'off');
      return;
    }
    if (!this.child && !this.starting && !this.failed) void this.begin();
    const state: ConnectorServingState = target === 'draining' ? 'draining' : this.host.hostState === 'serving' ? 'serving' : 'hold';
    if (this.child && state !== this.sentState) {
      this.sentState = state;
      this.send({ type: 'state', state });
    }
  }

  private send(msg: HostToChild): void {
    if (this.ipc && !this.ipc.destroyed) this.ipc.write(encodeIpcFrame(msg));
  }

  private set(patch: Partial<ConnectorRunnerStatus>): void {
    this.status = { ...this.status, ...patch };
  }

  private async begin(): Promise<void> {
    this.starting = true;
    const gen = ++this.generation;
    this.set({ state: 'starting', error: null });
    try {
      // On every start, including after a restart: the host enforces revoke-connector and the relay preserves new log kinds (R3).
      const feature = await this.host.connector.featureCheck();
      this.featureOk = feature.ok;
      if (!feature.ok) throw new Error(feature.why);
      if (gen !== this.generation) return;
      const session = await this.fetchSession();
      if (gen !== this.generation) return;
      this.session = session;
      this.host.connector.setOrigin(new URL(session.mcpUrl).origin);
      this.set({ url: session.mcpUrl, state: 'certificate' });
      const cert = await this.ensureCert(gen);
      if (gen !== this.generation || !cert) return;
      this.spawnChild();
      this.scheduleRefresh(gen);
    } catch (err) {
      if (gen !== this.generation) return;
      const why = err instanceof Error ? err.message : String(err);
      this.set({ state: 'error', error: why });
      this.log(`connector did not start: ${why}`);
      this.host.audit('connector-start-failed', { reason: why.slice(0, 200) });
      this.later(gen, RETRY_MS, () => {
        this.starting = false;
        this.sync();
      });
      return;
    }
    this.starting = false;
  }

  private later(gen: number, ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      if (gen === this.generation) fn();
    }, Math.max(1000, Math.min(ms, 2 ** 31 - 1)));
    t.unref?.();
    this.timers.push(t);
  }

  private async fetchSession(): Promise<EdgeSessionView> {
    if (this.opts.edgeSession) return this.opts.edgeSession();
    const creds = this.host.store.relayCredentialsFor(this.host.opts.deviceId, () => {
      throw new Error('this host has no relay credentials yet');
    });
    const res = await fetch(`${this.opts.relayOrigin}/mcp-edge/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ deviceId: creds.deviceId, hostSecret: creds.hostSecret }),
      signal: AbortSignal.timeout(15_000),
    });
    if (res.status === 404) throw new Error('your relay does not offer assistant addresses (no edge)');
    const body = (await res.json().catch(() => null)) as (EdgeSessionResponse & { error?: string }) | null;
    if (!res.ok || !body?.credential) throw new Error(body?.error ?? `the relay answered HTTP ${res.status}`);
    return { ...body, relayOrigin: this.opts.relayOrigin };
  }

  /** The saved certificate for this name and CA, or a new one from ACME. Kept on the host only. */
  private async ensureCert(gen: number, renewing = false): Promise<CertFiles | null> {
    const session = this.session!;
    const dir = join(this.dir, session.host, createHash('sha256').update(session.acmeDirectory).digest('hex').slice(0, 12));
    let files: CertFiles | null = null;
    try {
      files = certFiles(readFileSync(join(dir, 'key.pem'), 'utf8'), readFileSync(join(dir, 'cert.pem'), 'utf8'));
    } catch {
      files = null;
    }
    if (!files || renewing || Date.now() >= files.renewAt) {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const issued = await (this.opts.issue ?? issueEdgeCertificate)(() => this.session!, join(this.dir, 'acme-account.pem'), this.log);
      if (gen !== this.generation) return null;
      writePrivateFile(join(dir, 'key.pem'), issued.key);
      writePrivateFile(join(dir, 'cert.pem'), issued.cert);
      files = certFiles(issued.key, issued.cert);
      this.host.audit('connector-certificate', { host: session.host });
    }
    this.cert = files;
    // Renew at two thirds of the lifetime, and hand the child the new one.
    this.later(gen, files.renewAt - Date.now(), () => this.renew(gen, 0));
    return files;
  }

  /**
   * A renewal, retried with backoff while the current certificate is still valid
   * (security review of #627): at most RENEW_RETRY_MS.length tries, each well
   * inside the relay's 40 TXT writes an hour. Past its expiry the connector starts over.
   */
  private renew(gen: number, attempt: number): void {
    const current = this.cert;
    void this.ensureCert(gen, true).then(
      (c) => c && this.send({ type: 'cert', chain: c.cert, key: c.key }),
      (err: unknown) => {
        if (gen !== this.generation) return;
        const why = err instanceof Error ? err.message : String(err);
        const wait = (this.opts.renewRetryMs ?? RENEW_RETRY_MS)[attempt];
        const validTo = current ? Date.parse(new X509Certificate(current.cert).validTo) : 0;
        this.log(`certificate renewal failed (${attempt + 1}): ${why}`);
        this.host.audit('connector-renewal-failed', { attempt: attempt + 1, retry: wait !== undefined && Date.now() + wait < validTo });
        if (wait !== undefined && Date.now() + wait < validTo) this.later(gen, wait, () => this.renew(gen, attempt + 1));
        else this.later(gen, Math.max(1000, validTo - Date.now()), () => this.stopChild('off'));
      },
    );
  }

  /** A fresh tunnel credential before the current one runs out; refused (forgotten host): close now. */
  private scheduleRefresh(gen: number): void {
    const session = this.session!;
    this.later(gen, session.expiresAt - Date.now() - EDGE_REFRESH_LEAD_MS, () => {
      void this.fetchSession().then(
        (next) => {
          if (gen !== this.generation) return;
          this.session = next;
          this.send({ type: 'edge', credential: next.credential, tunnelUrl: next.tunnelUrl, host: next.host });
          this.scheduleRefresh(gen);
        },
        (err: unknown) => {
          this.log(`edge session refresh failed: ${err instanceof Error ? err.message : String(err)}`);
          // The current credential still counts until it runs out; the edge drops the tunnel then.
          this.later(gen, Math.min(RETRY_MS, Math.max(1000, session.expiresAt - Date.now())), () => this.scheduleRefresh(gen));
        },
      );
    });
  }

  private spawnChild(): void {
    const child = this.opts.launcher.launch();
    this.child = child;
    this.sentState = null;
    const ipc = child.stdio[3] as Duplex | null;
    if (!ipc) throw new Error('the connector child has no IPC socket');
    this.ipc = ipc;
    let tail = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (d: string) => {
      tail = (tail + d).slice(-2000);
      for (const line of d.split('\n')) if (line.trim()) this.log(line.trim());
    });
    const inflight = new Set<number>();
    const reader = new IpcFrameReader(
      (raw) => {
        const msg = parseChildMessage(raw);
        if (!msg) {
          // Anything malformed is counted, never acted on.
          this.host.audit('connector-ipc-refused', {});
          return;
        }
        if (msg.type === 'request') {
          if (inflight.size >= 128) return this.send({ type: 'response', reqId: msg.reqId, status: 503, headers: { 'retry-after': '5' }, body: '' });
          inflight.add(msg.reqId);
          const { type: _t, reqId, ...req } = msg;
          void this.host.connector
            .handle({ reqId, ...req })
            .catch(() => ({ status: 500, headers: { 'content-type': 'application/json' }, body: '{"error":"server_error"}' }))
            .then((r) => {
              inflight.delete(reqId);
              if (this.child === child) this.send({ type: 'response', reqId, ...r });
            });
          return;
        }
        if (msg.type === 'stats') this.set({ tunnel: msg.tunnel, ...(msg.error ? { error: msg.error } : {}) });
      },
      () => {
        this.host.audit('connector-ipc-refused', { reason: 'oversize' });
        child.kill('SIGKILL');
      },
    );
    ipc.on('data', (chunk: Buffer) => reader.push(chunk));
    ipc.on('error', () => undefined);
    child.on('exit', (code) => {
      if (this.child !== child) return;
      this.child = null;
      this.ipc = null;
      this.set({ state: 'error', error: `the connector stopped (exit ${code}) ${tail.trim().split('\n').pop() ?? ''}`.trim(), tunnel: 'closed' });
      const now = Date.now();
      this.restarts = this.restarts.filter((t) => t > now - RESTART_WINDOW_MS);
      this.restarts.push(now);
      // The next sync starts it again (a fresh session and certificate check), unless it keeps stopping.
      if (this.restarts.length > MAX_RESTARTS) this.failed = true;
      this.host.audit('connector-exited', { code: code ?? -1, restarting: !this.failed });
    });
    this.handOver();
    this.set({ state: 'serving', error: null });
    this.host.audit('connector-started', { mode: this.opts.launcher.mode, host: this.session?.host ?? null });
    this.sync();
  }

  /** What the child needs and nothing else: its certificate, its edge session, the host's state. */
  private handOver(): void {
    if (!this.cert || !this.session) return;
    this.send({ type: 'cert', chain: this.cert.cert, key: this.cert.key });
    this.send({ type: 'edge', credential: this.session.credential, tunnelUrl: this.session.tunnelUrl, host: this.session.host });
  }

  private stopChild(why: 'off' | 'stopped'): void {
    this.generation += 1;
    this.failed = false;
    this.starting = false;
    for (const t of this.timers.splice(0)) clearTimeout(t);
    const child = this.child;
    this.child = null;
    if (child) {
      this.send({ type: 'state', state: 'stopped' });
      this.send({ type: 'shutdown' });
      this.ipc?.destroy();
      this.ipc = null;
      const exited = child.exitCode !== null || child.signalCode !== null;
      this.exiting = exited ? Promise.resolve() : new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill('SIGTERM');
      const hard = setTimeout(() => child.kill('SIGKILL'), 3000);
      hard.unref?.();
      child.once('exit', () => clearTimeout(hard));
      this.host.audit('connector-stopped', { reason: why });
    }
    this.sentState = null;
    this.set({ state: 'off', tunnel: 'closed' });
  }
}

/** Whether the isolated launcher can run here: Linux, with its root-owned script installed. */
export function isolatedLauncherAvailable(script = CONNECTOR_LAUNCH_SCRIPT): boolean {
  return process.platform === 'linux' && existsSync(script);
}

/**
 * `serve-cloud.ts`'s one call (S3b). Env:
 * - `SIDEBOARD_CONNECTOR_LAUNCH=direct` with `SIDEBOARD_CLOUD_TEST_HOOKS=1` (tests, a Mac e2e) uses the direct
 *   launcher on `SIDEBOARD_CONNECTOR_ENTRY` (default /app/dist/connector-child.cjs);
 * - otherwise the isolated launcher, or no connector at all: turning Assistants on is then refused with why.
 */
export function startConnectorFromEnv(host: CloudHost, env: NodeJS.ProcessEnv, relayUrl: string, log: (line: string) => void): ConnectorRunner | null {
  const launcher =
    env.SIDEBOARD_CLOUD_TEST_HOOKS === '1' && env.SIDEBOARD_CONNECTOR_LAUNCH === 'direct'
      ? directLauncher(env.SIDEBOARD_CONNECTOR_ENTRY?.trim() || '/app/dist/connector-child.cjs')
      : isolatedLauncherAvailable()
        ? isolatedLauncher()
        : null;
  if (!launcher) {
    host.connector.launchBlocked = 'this cloud host image has no isolated launcher for the connector; run sideboard cloud upgrade on your Mac';
    return null;
  }
  const u = new URL(relayUrl);
  const runner = new ConnectorRunner(host, { launcher, relayOrigin: `${u.protocol === 'wss:' ? 'https:' : 'http:'}//${u.host}`, log });
  runner.start();
  return runner;
}
