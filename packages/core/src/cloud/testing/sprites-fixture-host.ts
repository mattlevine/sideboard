import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { writeFileSync } from 'node:fs';
import tls from 'node:tls';
import type { Duplex } from 'node:stream';
import { HostWorkspaces } from '../host/host-workspaces.js';
import { identityCertificate } from '../identity-tls.js';
import { generateSigningKeyPair } from '../keys.js';
import { createCloudWorkspace, lockCloud } from '../client/client-flows.js';
import { parseSpritesEnv, startSpritesPool } from '../sprites/serve-sprites.js';
import { canary, startCloudStack } from './cloud-stack.js';
import { addPhone, approveAsOwner } from './flows.js';

/**
 * The cloud host of the Sprites fixture (scripts/cloud-sec/sprites-fixture.sh;
 * docs/system/self-hosted-cloud.md §21.13, phase 3), on a Fly machine with the
 * one public route (443 → 8080). Core's real cloud host, Sprites pool, router
 * and public route from this commit, with what `deploy` and the person would
 * supply played in-process: a relay on loopback and the owner's approval with
 * canary keys only. The pool calls the real Sprites API with the stack's real
 * host, fork and usage tokens (Fly secrets on this app), so the workspaces are
 * real Sprites forked from the real template.
 *
 * A control API on 127.0.0.1:9790, reached only through `fly machine exec`,
 * drives creates, wakes, stops, Lock, the budget and check 19's impostor.
 * No real API key, OAuth grant or GitHub credential ever enters it.
 */

const CONTROL_PORT = 9790;
const log = (line: string) => console.log(`[sprites-fixture-host] ${line}`);

async function main(): Promise<void> {
  const env = parseSpritesEnv(process.env.SIDEBOARD_CLOUD_SPRITES);
  const tokens = { host: process.env.SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN ?? '', fork: process.env.SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN ?? '', usage: process.env.SIDEBOARD_CLOUD_SPRITES_USAGE_TOKEN || undefined };
  for (const k of ['SIDEBOARD_CLOUD_SPRITES_HOST_TOKEN', 'SIDEBOARD_CLOUD_SPRITES_FORK_TOKEN', 'SIDEBOARD_CLOUD_SPRITES_USAGE_TOKEN']) delete process.env[k];
  if (!env || !tokens.host || !tokens.fork) throw new Error('needs SIDEBOARD_CLOUD_SPRITES and the host and fork tokens');
  const stack = await startCloudStack();
  const keys = { a: canary(), b: canary() };
  const { mac, result } = await approveAsOwner(stack, [
    { id: 'env:/a:A_KEY', project: '/a', name: 'A_KEY', kind: 'env', version: 1, value: keys.a, cloudOnly: true, cloudOnlyConfirmed: true },
    { id: 'env:/b:B_KEY', project: '/b', name: 'B_KEY', kind: 'env', version: 1, value: keys.b, cloudOnly: true, cloudOnlyConfirmed: true },
  ]);
  if (!result.ok) throw new Error('owner approval failed');
  const phone = await addPhone(stack, mac);
  const host = stack.host;
  const workspaces = new HostWorkspaces(host);
  // Fixture only: a quicker meter, so budget rows answer within a run.
  const served = startSpritesPool(host, workspaces, env, tokens, log);
  const pool = served.pool;
  const realMonthCents = pool.fly.monthCents?.bind(pool.fly);
  let impostor: { accept(s: Duplex): void; stats: { streams: number; appBytes: number } } | null = null;
  const realAccept = (s: Duplex) => host.router.acceptStream(s);
  (served.route as unknown as { o: { accept(s: Duplex): boolean } }).o.accept = (s) => (impostor ? (impostor.accept(s), true) : realAccept(s));
  log(`cloud host ${host.identity.publicKey}; route on :${env.routePort}`);

  const rows = () => host.machines.all().map((r) => ({ workspaceId: r.workspaceId, machineId: r.machineId, project: r.project, state: r.state, pinned: Boolean(r.bootKey), connected: Boolean(r.machineId && host.router.control(r.machineId)) }));
  const untilReady = async (workspaceId: string, timeoutMs: number) => {
    const t0 = Date.now();
    for (;;) {
      const r = host.machines.byWorkspace(workspaceId);
      if (r?.machineId && r.state === 'started' && host.router.control(r.machineId)) return true;
      if (Date.now() - t0 > timeoutMs) return false;
      await new Promise((res) => setTimeout(res, 200));
    }
  };
  const routes: Record<string, (b: Record<string, unknown>) => Promise<unknown>> = {
    '/state': async () => ({ pin: host.identity.publicKey, poolReady: pool.ready, hold: host.hold, rows: rows(), cents: pool.centsThisMonth, budgetStopped: pool.budgetStopped, canaryPrefixes: { a: keys.a.slice(0, 16), b: keys.b.slice(0, 16) } }),
    '/create': async (b) => {
      const t0 = Date.now();
      const made = await createCloudWorkspace(mac, { project: String(b.project), repo: '', branch: 'main', title: String(b.title ?? 'fixture'), harness: 'claude' }, { timeoutMs: 300_000 });
      const ok = made.workspaceId ? await untilReady(made.workspaceId, 300_000) : false;
      return { ...made, readyMs: ok ? Date.now() - t0 : null, row: rows().find((r) => r.workspaceId === made.workspaceId) ?? null };
    },
    '/wake': async (b) => {
      const t0 = Date.now();
      const ok = await pool.wake(String(b.workspaceId));
      const ready = ok ? await untilReady(String(b.workspaceId), 180_000) : false;
      return { ok, readyMs: ready ? Date.now() - t0 : null };
    },
    '/recreate': async (b) => {
      const t0 = Date.now();
      const made = await pool.recreate(String(b.workspaceId));
      const ok = made ? await untilReady(made.workspaceId, 300_000) : false;
      return { made, readyMs: ok ? Date.now() - t0 : null, row: made ? (rows().find((r) => r.workspaceId === made.workspaceId) ?? null) : null };
    },
    '/stop': async (b) => ({ ok: await pool.stop(String(b.workspaceId), 'fixture') }),
    '/meter': async (b) => {
      if (typeof b.maxMonthlyCents === 'number') pool.limits.maxMonthlyCents = b.maxMonthlyCents;
      // Fixture only: cents added to the real /v1/usage reading, so a whole-cent budget can be crossed within a run.
      if (typeof b.offsetCents === 'number') {
        const offset = b.offsetCents;
        pool.fly.monthCents = offset ? async (app, since) => (await realMonthCents!(app, since)) + offset : realMonthCents;
      }
      await pool.meter();
      return { cents: pool.centsThisMonth, budgetStopped: pool.budgetStopped, rows: rows() };
    },
    '/lock': async () => {
      const at = Date.now();
      const locked = await lockCloud(phone, { hostWaitMs: 10_000 });
      return { at, doneAt: Date.now(), ...locked };
    },
    '/impostor': async (b) => {
      // Every stream on the route goes to a TLS server with another key; count what the workspaces send after the handshake.
      const k = generateSigningKeyPair();
      const { cert, key } = identityCertificate(k.secretKey);
      const stats = { streams: 0, appBytes: 0 };
      const server = tls.createServer({ cert, key, minVersion: 'TLSv1.3' }, (s) => s.on('data', (d: Buffer) => (stats.appBytes += d.length)));
      impostor = { accept: (s) => (stats.streams++, server.emit('connection', s)), stats };
      const connectedBefore = rows().filter((r) => r.connected).length;
      for (const r of rows()) if (r.machineId) host.router.control(r.machineId)?.close('fixture impostor');
      await new Promise((res) => setTimeout(res, 1000));
      const stillConnected = rows().filter((r) => r.connected).length; // 0: every channel really dropped
      await new Promise((res) => setTimeout(res, Number(b.ms ?? 30_000) - 1000));
      impostor = null;
      const t0 = Date.now();
      // Every workspace that was connected before, whatever the row's state says.
      while (Date.now() - t0 < 90_000 && rows().filter((r) => r.machineId && r.connected).length < connectedBefore) await new Promise((res) => setTimeout(res, 250));
      return { stats, connectedBefore, stillConnected, reconnectedMs: Date.now() - t0, rows: rows() };
    },
    '/audit': async (b) => {
      const events = new Set(String(b.events ?? '').split(',').filter(Boolean));
      return host.store.audit().filter((e) => events.size === 0 || events.has(e.event)).slice(-Number(b.limit ?? 50)).map((e) => ({ time: e.time, event: e.event, data: e.data }));
    },
  };
  const jobs = new Map<string, { done: { result?: unknown; error?: string } | null }>();
  let seq = 0;
  createHttpServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = '';
    req.on('data', (d: Buffer) => (raw += d.toString('utf8')));
    req.on('end', () => {
      const body = (() => {
        try {
          return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        } catch {
          return {};
        }
      })();
      const reply = (out: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
      const path = (req.url ?? '').split('?')[0]!;
      if (path === '/job') {
        const job = jobs.get(String(body.id));
        return reply(job ? (job.done ? { done: true, ...job.done } : { done: false }) : { done: true, error: 'no such job' });
      }
      const route = routes[path];
      if (!route) return reply({ error: 'no such route' });
      const id = `j${++seq}`;
      const job: { done: { result?: unknown; error?: string } | null } = { done: null };
      jobs.set(id, job);
      route(body).then(
        (result) => (job.done = { result }),
        (err: unknown) => (job.done = { error: err instanceof Error ? err.message : String(err) }),
      );
      reply({ job: id });
    });
  }).listen(CONTROL_PORT, '127.0.0.1', () => {
    // Written once the control API listens: `up` waits for this file, and the checks call the API straight after.
    writeFileSync('/tmp/host.pid', String(process.pid)); // check 27 also freezes this process with SIGSTOP
    log(`control on 127.0.0.1:${CONTROL_PORT}`);
  });
}

main().catch((err: unknown) => {
  console.error(`[sprites-fixture-host] ${err instanceof Error ? err.stack : String(err)}`);
  process.exit(1);
});
