import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer as createTcpServer, connect as tcpConnect, type Server } from 'node:net';
import tls from 'node:tls';
import { FlyHttp } from '../fly/fly-http.js';
import type { WorkspaceFlyApi } from '../fly/fly-workspaces.js';
import { HostWorkspaces } from '../host/host-workspaces.js';
import { WorkspacePoolManager, type PoolConfig, type PoolLimits } from '../host/host-pool.js';
import { identityCertificate } from '../identity-tls.js';
import { generateSigningKeyPair } from '../keys.js';
import { createCloudWorkspace, lockCloud } from '../client/client-flows.js';
import { ROUTER_PORT } from '../workspace/wire.js';
import { canary, startCloudStack } from './cloud-stack.js';
import { addPhone, approveAsOwner } from './flows.js';

/**
 * The cloud host of the Fly fixture (docs/system/self-hosted-cloud.md §16,
 * "Fly provider checks use a disposable, credential-free fixture"), run on the
 * fixture's `<stack>-host` machine by `scripts/cloud-sec/fly-fixture.sh`.
 *
 * It is core's real cloud host, pool and 8791 router from this commit, with
 * what `deploy` and the person would supply played in-process: a relay on
 * loopback, the owner's approval with canary keys only (`SBX_CANARY_…`), and a
 * phone for Lock. The pool calls the real Machines API with the real
 * workspaces-app token (`SIDEBOARD_CLOUD_FLY_TOKEN`, a Fly secret on the host
 * app), so the workspace machines are real Fly machines on the stack's custom
 * network, booted from the real workspace image.
 *
 * Fixture-only changes, outside the checks' scope:
 * - every workspace machine is shared-cpu-1x with 1 GB (the stack's smallest
 *   size is 2 GB), to keep a fixture run cheap;
 * - a control API on 127.0.0.1:9790, reached only through Machines API exec,
 *   drives creates, wakes, stops, recovery, Lock and check 19's impostor;
 * - with FIXTURE_STANDINS=1 only, stand-ins for failures the fixture found
 *   (events read 50 at a time, one more running slot; see below).
 *
 * No real API key, OAuth grant or GitHub credential ever enters it.
 */

const env = process.env;
const flyToken = env.SIDEBOARD_CLOUD_FLY_TOKEN?.trim() ?? '';
delete env.SIDEBOARD_CLOUD_FLY_TOKEN;
const stackName = env.FIXTURE_STACK?.trim() ?? '';
const image = env.FIXTURE_WS_IMAGE?.trim() ?? '';
const region = env.FIXTURE_REGION?.trim() || 'sjc';
/**
 * FIXTURE_STANDINS=1: test-time stand-ins for failures the fixture found, never the product.
 * FlyHttp.machineEvents asks Fly for `?limit=1000`, which Fly refuses (400: limit must be in (0, 50]),
 * so the pool cannot meter and renews no lease. With this set, the pool here reads events with
 * `limit=50` so the other checks can run past the first lease. Results record that it was on.
 */
const standins = env.FIXTURE_STANDINS === '1';
/** With stand-ins, one more running slot: a recovery's destroyed machine keeps counting against `max_running` (recorded as a failure). */
const maxRunning = standins ? 4 : 3;
const CONTROL_PORT = 9790;

function log(line: string): void {
  console.log(`[fixture-host] ${line}`);
}

/** The pool's Machines API, with every workspace machine at the fixture's size (and, with FIXTURE_STANDINS, events read 50 at a time). */
function fixtureFly(token: string): WorkspaceFlyApi {
  const http = new FlyHttp(token);
  const auth = token.startsWith('FlyV1 ') ? token : `Bearer ${token}`;
  return new Proxy(http, {
    get(target, prop, receiver) {
      if (prop === 'machineEvents' && standins) {
        return async (app: string, id: string) => {
          const res = await fetch(`https://api.machines.dev/v1/apps/${encodeURIComponent(app)}/machines/${encodeURIComponent(id)}/events?limit=50`, { headers: { Authorization: auth } });
          if (!res.ok) throw new Error(`Fly events: ${res.status}`);
          const rows = (await res.json()) as { type?: unknown; status?: unknown; timestamp?: unknown }[];
          return rows.map((e) => ({ type: String(e.type ?? ''), status: String(e.status ?? ''), timestamp: Number(e.timestamp ?? 0) }));
        };
      }
      if (prop === 'createWorkspaceMachine') {
        return (app: string, spec: Parameters<WorkspaceFlyApi['createWorkspaceMachine']>[1]) =>
          target.createWorkspaceMachine(app, { ...spec, guest: { cpuKind: 'shared', cpus: 1, memoryMb: 1024 } });
      }
      const value = Reflect.get(target, prop, receiver) as unknown;
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
    },
  }) as WorkspaceFlyApi;
}

type ImpostorReport = {
  pin: string;
  connections: number;
  /** TLS record content types the clients sent, in order, per connection (22 handshake, 21 alert, 23 application data). */
  clientRecords: number[][];
  clientBytes: number[];
  handshakesCompleted: number;
  /** Decrypted application bytes the impostor received after a completed handshake: must be 0. */
  appBytes: number;
  tlsErrors: string[];
};

/**
 * S2 check 19 on Fly: a listener on the cloud host's private address and port
 * with a different key. A raw TCP front records every byte the workspace sends
 * (as TLS record types) and hands the stream to a TLS server holding the
 * impostor's key, which counts any decrypted byte.
 */
async function runImpostor(ms: number): Promise<ImpostorReport> {
  const keys = generateSigningKeyPair();
  const { cert, key } = identityCertificate(keys.secretKey);
  const report: ImpostorReport = { pin: keys.publicKey, connections: 0, clientRecords: [], clientBytes: [], handshakesCompleted: 0, appBytes: 0, tlsErrors: [] };
  const inner = tls.createServer({ cert, key, minVersion: 'TLSv1.3' }, (s) => {
    report.handshakesCompleted++;
    s.on('data', (d: Buffer) => {
      report.appBytes += d.length;
    });
    s.on('error', () => {});
  });
  inner.on('tlsClientError', (err) => report.tlsErrors.push(err.message.slice(0, 120)));
  await new Promise<void>((r) => inner.listen(0, '127.0.0.1', () => r()));
  const innerPort = (inner.address() as { port: number }).port;
  const front: Server = createTcpServer((sock) => {
    const n = report.connections++;
    report.clientRecords[n] = [];
    report.clientBytes[n] = 0;
    let pending = Buffer.alloc(0);
    const back = tcpConnect(innerPort, '127.0.0.1');
    sock.on('data', (d: Buffer) => {
      report.clientBytes[n]! += d.length;
      pending = Buffer.concat([pending, d]);
      while (pending.length >= 5) {
        const len = pending.readUInt16BE(3);
        if (pending.length < 5 + len) break;
        report.clientRecords[n]!.push(pending[0]!);
        pending = pending.subarray(5 + len);
      }
      back.write(d);
    });
    back.on('data', (d: Buffer) => sock.write(d));
    const end = () => {
      sock.destroy();
      back.destroy();
    };
    sock.on('close', end);
    back.on('close', end);
    sock.on('error', () => {});
    back.on('error', () => {});
  });
  await new Promise<void>((resolve, reject) => {
    front.once('error', reject);
    front.listen(ROUTER_PORT, '::', () => resolve());
  });
  await new Promise((r) => setTimeout(r, ms));
  await new Promise<void>((r) => front.close(() => r()));
  await new Promise<void>((r) => inner.close(() => r()));
  return report;
}

async function main(): Promise<void> {
  if (!flyToken || !stackName || !/@sha256:[0-9a-f]{64}$/.test(image)) throw new Error('needs SIDEBOARD_CLOUD_FLY_TOKEN, FIXTURE_STACK and FIXTURE_WS_IMAGE (pinned by digest)');
  const stack = await startCloudStack();
  // Canary keys only: one per project, confirmed cloud-only, so a launch on /a carries only /a's canary.
  const keys = { a: canary(), b: canary() };
  const { mac, result } = await approveAsOwner(stack, [
    { id: 'env:/a:A_KEY', project: '/a', name: 'A_KEY', kind: 'env', version: 1, value: keys.a, cloudOnly: true, cloudOnlyConfirmed: true },
    { id: 'env:/b:B_KEY', project: '/b', name: 'B_KEY', kind: 'env', version: 1, value: keys.b, cloudOnly: true, cloudOnlyConfirmed: true },
  ]);
  if (!result.ok) throw new Error('owner approval failed');
  const phone = await addPhone(stack, mac);
  const host = stack.host;
  const workspaces = new HostWorkspaces(host);
  const config: PoolConfig = {
    stack: stackName,
    app: `${stackName}-workspaces`,
    region,
    image,
    size: 'medium',
    volumeGb: 1,
    idleStopMs: 15 * 60_000,
    hostAddress: `${stackName}-host.internal`,
    hostPort: ROUTER_PORT,
    egressAllow: [],
    preview: true,
  };
  const limits: PoolLimits = { maxRunning, maxMachines: 6, sizes: ['medium', 'large'], maxMachineHours: 20, maxCreatesPerHour: 10 };
  const pool = new WorkspacePoolManager(host, workspaces, fixtureFly(flyToken), config, limits, { meterMs: 20_000 });
  pool.start();
  await host.router.listen({ port: ROUTER_PORT, host: '::' });
  log(`cloud host ${host.identity.publicKey}; router on [::]:${ROUTER_PORT}; pool for ${config.app}${standins ? '; stand-ins on' : ''}`);

  const ready = (workspaceId: string) => {
    const row = host.machines.byWorkspace(workspaceId);
    return Boolean(row?.machineId && row.state === 'started' && host.router.control(row.machineId));
  };
  const untilReady = async (workspaceId: string, timeoutMs: number) => {
    const t0 = Date.now();
    while (!ready(workspaceId)) {
      if (Date.now() - t0 > timeoutMs) return false;
      await new Promise((r) => setTimeout(r, 100));
    }
    return true;
  };
  const rows = () =>
    host.machines.all().map((r) => ({ workspaceId: r.workspaceId, machineId: r.machineId, project: r.project, address: r.address, volumeId: r.volumeId, state: r.state, connected: Boolean(r.machineId && host.router.control(r.machineId)) }));

  const routes: Record<string, (body: Record<string, unknown>) => Promise<unknown>> = {
    '/state': async () => ({ pin: host.identity.publicKey, standins, poolReady: pool.ready, hold: host.hold, rows: rows(), canaryPrefixes: { a: keys.a.slice(0, 16), b: keys.b.slice(0, 16) } }),
    '/create': async (b) => {
      const t0 = Date.now();
      const made = await createCloudWorkspace(mac, { project: String(b.project), repo: String(b.repo ?? ''), branch: String(b.branch ?? 'main'), title: String(b.title ?? 'fixture'), harness: 'claude' }, { timeoutMs: 240_000 });
      const createdMs = Date.now() - t0;
      const ok = made.workspaceId ? await untilReady(made.workspaceId, 240_000) : false;
      return { ...made, createdMs, readyMs: ok ? Date.now() - t0 : null, row: rows().find((r) => r.workspaceId === made.workspaceId) ?? null };
    },
    '/wake': async (b) => {
      const t0 = Date.now();
      const ok = await pool.wake(String(b.workspaceId));
      const woke = Date.now() - t0;
      const r = ok ? await untilReady(String(b.workspaceId), 120_000) : false;
      return { ok, wakeMs: woke, readyMs: r ? Date.now() - t0 : null };
    },
    '/stop': async (b) => {
      const t0 = Date.now();
      return { ok: await pool.stop(String(b.workspaceId), 'fixture'), ms: Date.now() - t0 };
    },
    '/idle-stop': async () => {
      // The real idle path (snapshots refused in preview), with the idle threshold at zero for this pass only.
      const before = pool.config.idleStopMs;
      pool.config.idleStopMs = 0;
      const t0 = Date.now();
      try {
        while (Date.now() - t0 < 30_000 && rows().some((r) => r.connected && !workspaces.lastIdle.get(r.workspaceId))) await new Promise((r) => setTimeout(r, 250));
        await pool.idleStop();
      } finally {
        pool.config.idleStopMs = before;
      }
      return { ms: Date.now() - t0, rows: rows() };
    },
    '/recreate': async (b) => {
      const t0 = Date.now();
      const fresh = await pool.recreate(String(b.workspaceId));
      const ok = fresh ? await untilReady(fresh.workspaceId, 240_000) : false;
      return { fresh, readyMs: ok ? Date.now() - t0 : null, row: fresh ? rows().find((r) => r.workspaceId === fresh.workspaceId) : null };
    },
    '/impostor': async (b) => {
      // Close the real router (its control channels drop, so every workspace redials), serve the impostor, then the real router again.
      await host.router.close();
      const report = await runImpostor(Number(b.ms ?? 20_000));
      await host.router.listen({ port: ROUTER_PORT, host: '::' });
      const t0 = Date.now();
      while (Date.now() - t0 < 60_000 && rows().some((r) => r.state === 'started' && !r.connected)) await new Promise((r) => setTimeout(r, 250));
      return { report, reconnectedMs: Date.now() - t0, rows: rows() };
    },
    '/lock': async () => {
      const at = Date.now();
      const locked = await lockCloud(phone, { hostWaitMs: 10_000 });
      return { at, ...locked };
    },
    '/audit': async (b) => {
      const events = new Set(String(b.events ?? '').split(',').filter(Boolean));
      return host.store
        .audit()
        .filter((e) => events.size === 0 || events.has(e.event))
        .slice(-Number(b.limit ?? 50))
        .map((e) => ({ time: e.time, event: e.event, data: e.data }));
    },
  };

  const jobs = new Map<string, { done: { result?: unknown; error?: string } | null }>();
  let jobSeq = 0;
  const control = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (d: Buffer) => (raw += d.toString('utf8')));
    req.on('end', () => {
      let body: Record<string, unknown> = {};
      try {
        body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      } catch {
        // empty body
      }
      const reply = (out: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      const path = (req.url ?? '').split('?')[0]!;
      // Machines API exec calls are short: a long operation runs as a job, and the runner polls `/job`.
      if (path === '/job') {
        const job = jobs.get(String(body.id));
        reply(job ? (job.done ? { done: true, ...job.done } : { done: false }) : { done: true, error: 'no such job' });
        return;
      }
      const route = routes[path];
      if (!route) {
        res.writeHead(404).end('{}');
        return;
      }
      const id = `j${++jobSeq}`;
      const job: { done: { result?: unknown; error?: string } | null } = { done: null };
      jobs.set(id, job);
      route(body).then(
        (result) => (job.done = { result }),
        (err: unknown) => (job.done = { error: err instanceof Error ? err.message : String(err) }),
      );
      reply({ job: id });
    });
  });
  control.requestTimeout = 0;
  await new Promise<void>((r) => control.listen(CONTROL_PORT, '127.0.0.1', () => r()));
  log(`control API on 127.0.0.1:${CONTROL_PORT}; ready`);
}

main().catch((err: unknown) => {
  console.error(`[fixture-host] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
