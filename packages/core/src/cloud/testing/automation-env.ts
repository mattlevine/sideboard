import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http, { type IncomingHttpHeaders } from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import type { AutomationBundle, AutomationGrant, AutomationQuery } from '../automation/types.js';
import { openAutomationRun, provideAutomationKeys } from '../host/automation-inject.js';
import { newMachineToken } from '../host/launch-bearers.js';
import type { WorkspaceRow } from '../host/machine-registry.js';
import { vendorTls, writeVendorTrust } from '../workspace/automation-intercept.js';
import { startSniProxy } from '../workspace/sni-proxy.js';
import { startCloudStack, until } from './cloud-stack.js';
import { approveAsOwner } from './flows.js';

/**
 * A cloud automation's keys, in one process (docs/system/cloud-automations-keys.md):
 * a real relay, cloud host and router; a fake Supabase and Vercel; and an
 * automation machine behind its own egress proxy, which ends TLS for the
 * vendor hosts with a CA made here. Tests only.
 */

export const PROJECT = 'abcdefghijklmnopqrst';
export const TEAM = 'team_example1';
export const KEYS: Record<string, string> = { SUPABASE_ACCESS_TOKEN: 'sbp_real_key_never_in_the_sandbox', VERCEL_TOKEN: 'vercelRealKeyNeverInTheSandbox' };

export function grant(over: Partial<AutomationGrant> = {}): AutomationGrant {
  return {
    id: 'auto-1',
    name: 'Example report',
    when: { kind: 'interval', everyMinutes: 15 } as unknown as AutomationGrant['when'],
    chatId: 'chat-1',
    command: 'python3 -u report.py',
    cwd: '/Users/someone/report',
    home: '/Users/someone',
    variables: {},
    keyNames: ['SUPABASE_ACCESS_TOKEN', 'VERCEL_TOKEN'],
    timeoutMinutes: 10,
    sourceFiles: ['/Users/someone/report/report.py'],
    stateFiles: [],
    limits: {
      supabase: { projects: [PROJECT], settingFields: ['site_url', 'disable_signup'], maxWindowMinutes: 60 },
      vercel: { teamId: TEAM, projects: ['prj_1'], maxWindowMinutes: 120 },
      maxRequestsPerRun: 20,
    },
    safeToRunTwice: true,
    ...over,
  };
}

export const bundle = (g: AutomationGrant): AutomationBundle => ({ grant: g, version: 'v1', files: [] });

export type Seen = { vendor: 'supabase' | 'vercel'; method: string; url: string; headers: IncomingHttpHeaders; body: string };

type Answer = { status?: number; body: unknown; headers?: Record<string, string> };

/** Both vendors on one server: what arrives is kept, and `answers` overrides by path. */
export async function fakeVendors() {
  const seen: Seen[] = [];
  const answers = new Map<string, Answer>();
  /** Paths that are never answered. */
  const hold = new Set<string>();
  /** Held requests whose connection the host then closed. */
  const dropped: string[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const [, vendor, rest] = /^\/(supabase|vercel)(\/.*)$/.exec(req.url ?? '')!;
      seen.push({ vendor: vendor as Seen['vendor'], method: req.method!, url: rest!, headers: req.headers, body });
      const path = rest!.split('?')[0]!;
      if (hold.has(path)) return void res.on('close', () => dropped.push(path));
      let out: Answer = answers.get(path) ?? { body: { ok: true } };
      if (!answers.has(path)) {
        if (path.endsWith('/config/auth')) out = { body: { site_url: 'https://app.example', disable_signup: true, smtp_pass: 'smtp-secret', jwt_secret: 'jwt-secret' } };
        else if (path === `/v2/teams/${TEAM}`) out = { body: { id: TEAM, slug: 'acme', name: 'Acme', billing: { email: 'billing@example.com' } } };
        else if (path.startsWith('/v9/projects/')) out = { body: { id: 'prj_1', name: 'web', accountId: TEAM, env: [{ value: 'env-secret' }], protectionBypass: { s: {} } } };
      }
      res.writeHead(out.status ?? 200, { 'content-type': 'application/json', 'set-cookie': 'session=1', ...out.headers });
      res.end(typeof out.body === 'string' ? out.body : JSON.stringify(out.body));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  return {
    seen,
    answers,
    hold,
    dropped,
    upstream: { supabase: `${url}/supabase`, vercel: `${url}/vercel` },
    close: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))),
  };
}

export async function startAutomationEnv(opts: { listed?: boolean } = {}) {
  const vendors = await fakeVendors();
  const clock = { skew: 0 };
  const stack = await startCloudStack();
  await stack.startHost({ now: () => Date.now() + clock.skew });
  await until(() => stack.host.relayMerged, 5000, 'merged');
  expect((await approveAsOwner(stack, [])).result.ok).toBe(true);
  await until(() => !stack.host.hold, 5000, 'attested');
  // Set after the clients connected: turning it on over the wire is the last slice's (the keys doc).
  if (opts.listed !== false) Object.assign(stack.host.opts, { lists: ['automations'] });
  const keys = { ...KEYS };
  provideAutomationKeys(stack.host, { keys: { keyValue: (_id, name) => keys[name] }, upstream: vendors.upstream });
  const { port } = await stack.host.router.listen({ port: 0, host: '127.0.0.1' });
  const target = { host: '127.0.0.1', port, pin: stack.host.identity.publicKey };
  const dir = mkdtempSync(join(tmpdir(), 'cloud-auto-'));
  const files = { bundle: join(dir, 'vendor-ca-bundle.pem'), extra: join(dir, 'vendor-extra-ca.pem') };
  const tls = vendorTls();
  // No system bundle of the computer running the tests.
  writeVendorTrust(files, tls.ca, { bundle: join(dir, 'none') });
  const cleanup: (() => Promise<unknown>)[] = [];

  async function machine(input: { repo?: string } = {}) {
    const minted = newMachineToken();
    const n = stack.host.machines.all().length + 1;
    const row = { machineId: `mauto${n}`, workspaceId: `ws_auto000${n}`, project: 'automation', address: null, tokenHash: minted.tokenHash, repo: input.repo ?? '', branch: '', title: 'Automation', volumeId: `vol_${n}`, createdAt: Date.now(), createOpId: null, state: 'stopped', taintMarker: null, lastActivity: null } as WorkspaceRow;
    stack.host.machines.upsert(row);
    const refusedHere: string[] = [];
    const egress = await startSniProxy({ listenHost: '127.0.0.1', tlsPort: 0, httpPort: 0, resolve: async () => [], router: target, machineToken: minted.token, vendor: tls, onDecision: (d) => void (d.allowed || refusedHere.push(d.reason)) });
    cleanup.push(() => egress.close());

    /** One HTTPS request as a script would send it, through the proxy's certificate. */
    const request = (host: string, method: string, path: string, input: { token?: string | null; body?: unknown; headers?: Record<string, string>; signal?: AbortSignal } = {}) =>
      new Promise<{ status: number; body: any; text: string; headers: IncomingHttpHeaders }>((resolve, reject) => {
        const text = input.body === undefined ? undefined : typeof input.body === 'string' ? input.body : JSON.stringify(input.body);
        const req = https.request(
          {
            host: '127.0.0.1',
            port: egress.tlsPort,
            servername: host,
            ca: readFileSync(files.bundle, 'utf8'),
            method,
            path,
            agent: false,
            ...(input.signal ? { signal: input.signal } : {}),
            headers: { host, ...(input.token ? { authorization: `Bearer ${input.token}` } : {}), ...(text !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) } : {}), ...input.headers },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (c: Buffer) => chunks.push(c));
            res.on('end', () => {
              const out = Buffer.concat(chunks).toString('utf8');
              let parsed: unknown = null;
              try {
                parsed = JSON.parse(out);
              } catch {
                // text
              }
              resolve({ status: res.statusCode ?? 0, body: parsed, text: out, headers: res.headers });
            });
          },
        );
        req.on('error', reject);
        req.end(text);
      });

    return { machineId: row.machineId, egress, request, refusedHere };
  }

  return {
    vendors,
    stack,
    keys,
    clock,
    files,
    dir,
    machine,
    open: (queries: AutomationQuery[] | 'record', over: Partial<AutomationGrant> = {}, machineId?: string) => openAutomationRun(stack.host, { bundle: bundle(grant(over)), queries, ...(machineId ? { machineId } : {}) }),
    audits: (event: string) => stack.host.store.audit().filter((a) => a.event === event),
    async close() {
      for (const c of cleanup) await c();
      await stack.close();
      await vendors.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export type AutomationEnv = Awaited<ReturnType<typeof startAutomationEnv>>;
