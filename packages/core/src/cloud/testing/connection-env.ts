import { randomBytes } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { expect } from 'vitest';
import { AUTOMATIONS_FEATURE } from '../automation/types.js';
import type { PushItem } from '../client/client-flows.js';
import { CONNECTIONS_FEATURE } from '../connection-item.js';
import { newMachineToken } from '../host/launch-bearers.js';
import { connectionsCarry, noteConnections } from '../workspace/connection-intercept.js';
import { fetchLaunchEnv } from '../workspace/host-link.js';
import { startSniProxy, type EgressDecision } from '../workspace/sni-proxy.js';
import { canary, startCloudStack, until } from './cloud-stack.js';
import { approveAsOwner } from './flows.js';
import { startWorkspaces } from './workspace-stack.js';

/**
 * Sharing the connected Vercel and Supabase tokens (§28), in one process: a
 * real relay, cloud host and owner Mac; one fake server standing for both
 * vendors; and a workspace machine behind its own egress proxy, set up as
 * entry.ts does and told what the host lists by its own `welcome`. Tests only,
 * every token made up.
 */

export type VendorRequest = { vendor: string; method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
export type VendorReply = { status?: number; headers?: Record<string, string>; body?: unknown };

/** Both vendors: records what arrives, answers what `route` says (default `{ ok: true }`). */
export async function startFakeVendors() {
  const requests: VendorRequest[] = [];
  const fake = {
    requests,
    route: (_req: VendorRequest, _res: http.ServerResponse): VendorReply | 'taken' => ({}),
  };
  const serve = (vendor: string) =>
    http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const seen = { vendor, method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString('utf8') };
        requests.push(seen);
        const out = fake.route(seen, res);
        if (out === 'taken') return;
        const body = typeof out.body === 'string' ? out.body : JSON.stringify(out.body ?? { ok: true });
        res.writeHead(out.status ?? 200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...out.headers }).end(body);
      });
    });
  const servers = { vercel: serve('vercel'), supabase: serve('supabase') };
  const upstream = { vercel: '', supabase: '' };
  for (const [vendor, server] of Object.entries(servers)) {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    upstream[vendor as keyof typeof upstream] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }
  return Object.assign(fake, {
    upstream,
    async close() {
      for (const server of Object.values(servers)) {
        server.closeAllConnections();
        await new Promise((r) => server.close(r));
      }
    },
  });
}

export async function startConnectionEnv(opts: { lists?: readonly string[]; items?: PushItem[] } = {}) {
  const tokens = { vercel: `made-up-vercel-${canary()}`, supabase: `sbp_${randomBytes(20).toString('hex')}` };
  const fake = await startFakeVendors();
  const stack = await startCloudStack();
  await stack.startHost({ lists: opts.lists ?? [AUTOMATIONS_FEATURE, CONNECTIONS_FEATURE], connections: { upstream: fake.upstream } });
  await until(() => stack.host.relayMerged, 5000, 'merged');
  const connector = (service: 'vercel' | 'supabase', name: string): PushItem => ({ id: `connector:${service}`, project: '', name, kind: 'connector', version: 1, value: tokens[service], cloudOnly: false });
  const { mac, result } = await approveAsOwner(stack, opts.items ?? [connector('vercel', 'VERCEL_TOKEN'), connector('supabase', 'SUPABASE_ACCESS_TOKEN')]);
  expect(result.ok).toBe(true);
  await until(() => !stack.host.hold, 5000, 'attested');
  const workspaces = await startWorkspaces(stack, { signIn: false });
  const cleanup: (() => Promise<unknown>)[] = [];

  async function machine(input: { project?: string; kind?: 'orchestration' | 'automation' } = {}) {
    const minted = newMachineToken();
    let flag = '';
    let heard = () => {};
    const welcomed = new Promise<void>((r) => (heard = r));
    const m = await workspaces.machine({
      project: input.project ?? '/repo/a',
      token: minted.token,
      ...(input.kind ? { kind: input.kind } : {}),
      onConnections: (listed) => (noteConnections(flag, listed), heard()),
    });
    flag = join(m.dir, 'connections');
    /** Names the proxy looked up itself: what it sent straight out, not through the host. */
    const spliced: string[] = [];
    const decisions: EgressDecision[] = [];
    const carry = connectionsCarry(m.boot, flag);
    if (!carry) throw new Error('every workspace machine carries the connections');
    const egress = await startSniProxy({ listenHost: '127.0.0.1', tlsPort: 0, httpPort: 0, resolve: async (name) => (spliced.push(name), []), router: workspaces.target, machineToken: minted.token, connections: carry, onDecision: (d) => decisions.push(d) });
    cleanup.push(() => egress.close());
    m.start();
    await welcomed;
    const launch = async (chatId = 'c') => {
      const out = await fetchLaunchEnv(workspaces.target, m.token, { workspaceId: m.workspaceId, chatId, harness: 'command' });
      return { ...out, end: () => void stack.host.router.bearers.endLaunch(out.launchId, 'exit') };
    };
    /** One HTTPS request as a CLI would send it. Rejects when the answer is cut off. */
    const request = (service: 'vercel' | 'supabase', method: string, path: string, req: { token?: string | null; body?: unknown; headers?: Record<string, string>; host?: string } = {}) =>
      new Promise<{ status: number; body: any; text: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        const host = req.host ?? `api.${service}.com`;
        const text = req.body === undefined ? undefined : JSON.stringify(req.body);
        const out = https.request(
          {
            host: '127.0.0.1',
            port: egress.tlsPort,
            servername: host,
            ca: carry.tls.ca,
            method,
            path,
            agent: false,
            headers: {
              host,
              ...(req.token ? { authorization: `Bearer ${req.token}` } : {}),
              ...(text !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) } : {}),
              ...req.headers,
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('error', reject);
            res.on('end', () => {
              const all = Buffer.concat(chunks).toString('utf8');
              let parsed: unknown = null;
              try {
                parsed = JSON.parse(all);
              } catch {
                // text
              }
              resolve({ status: res.statusCode ?? 0, body: parsed, text: all, headers: res.headers });
            });
          },
        );
        out.on('error', reject);
        out.end(text);
      });
    return { machine: m, workspaceId: m.workspaceId, egress, flag, spliced, decisions, launch, request };
  }

  const audits = (event: string) => stack.host.store.audit().filter((a) => a.event === event);

  return {
    tokens,
    fake,
    stack,
    mac,
    workspaces,
    machine,
    audits,
    async close() {
      for (const c of cleanup) await c();
      await workspaces.close();
      await stack.close();
      await fake.close();
    },
  };
}

export type ConnectionEnv = Awaited<ReturnType<typeof startConnectionEnv>>;
