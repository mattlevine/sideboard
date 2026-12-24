import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect } from 'vitest';
import { newMachineToken } from '../host/launch-bearers.js';
import { changeGithubApp } from '../client/github-app.js';
import type { PushItem } from '../client/client-flows.js';
import type { HostCard } from '../client/client-state.js';
import type { CloudClient } from '../client/cloud-client.js';
import { buildAllowlist } from '../workspace/egress-policy.js';
import { caFiles, githubTls, githubTrustEnv, writeGithubTrust } from '../workspace/github-ca.js';
import { fetchLaunchEnv } from '../workspace/host-link.js';
import { startSniProxy } from '../workspace/sni-proxy.js';
import { startCloudStack, until } from './cloud-stack.js';
import { startFakeGithub } from './fake-github.js';
import { addPhone, approveAsOwner } from './flows.js';
import { startWorkspaces } from './workspace-stack.js';

/**
 * The S4 GitHub test environment (docs/system/self-hosted-cloud.md §16 S4):
 * a real relay, cloud host, owner Mac and phone; a fake GitHub; a workspace
 * machine behind its own egress proxy, which ends TLS for github.com with a CA
 * made here; and, in place of the stub resolver and nftables, a CONNECT proxy
 * that leads `github.com:443` to it. Tests only.
 */

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function startGithubEnv(opts: { askMs?: number; items?: PushItem[]; app?: boolean; publicRepos?: string[]; repos?: string[]; organizations?: string[]; beforeForward?: () => Promise<void> } = {}) {
  const fake = await startFakeGithub(opts.repos, { publicRepos: opts.publicRepos ?? [], organizations: opts.organizations ?? [] });
  const clock = { skew: 0 };
  const stack = await startCloudStack();
  const hooks = { beforeForward: opts.beforeForward };
  /** What the machines' egress proxies refused themselves. */
  const egressRefused: string[] = [];
  /** Names the egress proxies looked up, which they do only to carry a connection past the cloud host. */
  const carriedDirect: string[] = [];
  await stack.startHost({
    now: () => Date.now() + clock.skew,
    github: { upstream: fake.upstream, ...(opts.askMs ? { askMs: opts.askMs } : {}), beforeForward: async () => hooks.beforeForward?.() },
  });
  await until(() => stack.host.relayMerged, 5000, 'merged');
  const { mac, result } = await approveAsOwner(stack, opts.items ?? []);
  expect(result.ok).toBe(true);
  await until(() => !stack.host.hold, 5000, 'attested');
  const phone = await addPhone(stack, mac);
  if (opts.app !== false) expect((await changeGithubApp(mac, { code: fake.code() })).ok).toBe(true);
  const workspaces = await startWorkspaces(stack);
  const dir = mkdtempSync(join(tmpdir(), 'cloud-gh-'));
  const tls = githubTls();
  const trust = join(dir, 'github');
  // No system bundle or system git config of the computer running the tests.
  writeGithubTrust(trust, tls.ca, { bundle: join(dir, 'none'), systemConfig: join(dir, 'none') });
  const cleanup: (() => Promise<unknown> | unknown)[] = [];

  /** A machine with its egress proxy, and the CONNECT proxy its "agent" reaches GitHub through. */
  async function machine(input: { project?: string; repo?: string; workspaceId?: string; harness?: Parameters<typeof workspaces.machine>[0]['harness']; clone?: boolean; allow?: string[] } = {}) {
    const minted = newMachineToken();
    const egress = await startSniProxy({ listenHost: '127.0.0.1', tlsPort: 0, httpPort: 0, allow: () => buildAllowlist('claude', input.allow ?? []), resolve: async (host) => (carriedDirect.push(host), []), router: workspaces.target, machineToken: minted.token, github: tls, onDecision: (d) => void (d.allowed || egressRefused.push(d.reason)) });
    const connect = http.createServer();
    connect.on('connect', (req, client, head) => {
      // Only the two names the stub would send to the proxy.
      if (req.url !== 'github.com:443' && req.url !== 'api.github.com:443') return void client.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      const upstream = net.connect({ host: '127.0.0.1', port: egress.tlsPort }, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        upstream.write(head);
        client.pipe(upstream);
        upstream.pipe(client);
      });
      upstream.on('error', () => client.destroy());
      client.on('error', () => upstream.destroy());
    });
    await new Promise<void>((r) => connect.listen(0, '127.0.0.1', r));
    const proxyUrl = `http://127.0.0.1:${(connect.address() as net.AddressInfo).port}`;
    // `clone`: the workspace host really clones the repo at boot, as the image does, through the same proxy.
    const m = await workspaces.machine({
      project: input.project ?? '/repo/a',
      ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
      repo: input.repo ?? 'owner/repo',
      token: minted.token,
      ...(input.harness ? { harness: input.harness } : {}),
      ...(input.clone ? { githubTrustDir: trust, clone: true, baseEnv: { HOME: mkdtempSync(join(dir, 'home-')), HTTPS_PROXY: proxyUrl, GIT_AUTHOR_NAME: 'agent', GIT_AUTHOR_EMAIL: 'agent@example.com', GIT_COMMITTER_NAME: 'agent', GIT_COMMITTER_EMAIL: 'agent@example.com' } } : {}),
    });
    cleanup.push(async () => {
      connect.closeAllConnections();
      connect.close();
      await egress.close();
    });

    const launch = async (chatId = 'c') => {
      const out = await fetchLaunchEnv(workspaces.target, m.token, { workspaceId: m.workspaceId, chatId, harness: 'claude' });
      return { ...out, token: out.env.GH_TOKEN!, end: () => void stack.host.router.bearers.endLaunch(out.launchId, 'exit') };
    };

    /** The agent's environment for one launch: what the workspace host would spawn a harness with, and nothing of this computer's. */
    const agentEnv = (env: Record<string, string>): Record<string, string> => ({
      PATH: process.env.PATH ?? '',
      HOME: mkdtempSync(join(dir, 'home-')),
      HTTPS_PROXY: proxyUrl,
      GIT_TERMINAL_PROMPT: '0',
      GIT_AUTHOR_NAME: 'agent',
      GIT_AUTHOR_EMAIL: 'agent@example.com',
      GIT_COMMITTER_NAME: 'agent',
      GIT_COMMITTER_EMAIL: 'agent@example.com',
      ...env,
      ...githubTrustEnv(trust),
    });

    const run = (env: Record<string, string>, cwd: string, ...argv: string[]) =>
      new Promise<{ code: number; out: string }>((resolve) => {
        execFile(argv[0]!, argv.slice(1), { cwd, env: agentEnv(env), timeout: 20_000 }, (err, stdout, stderr) => resolve({ code: err ? ((err as { code?: number }).code ?? 1) : 0, out: `${stdout}${stderr}` }));
      });

    /** One HTTPS request as `gh` or a script would send it, through the egress proxy's certificate. */
    const request = (method: string, path: string, input: { token?: string | null; body?: unknown; host?: string; headers?: Record<string, string>; signal?: AbortSignal } = {}) =>
      new Promise<{ status: number; body: any; text: string; headers: http.IncomingHttpHeaders }>((resolve, reject) => {
        const host = input.host ?? 'api.github.com';
        const text = input.body === undefined ? undefined : typeof input.body === 'string' ? input.body : JSON.stringify(input.body);
        const req = https.request(
          {
            host: '127.0.0.1',
            port: egress.tlsPort,
            servername: host,
            ca: readFileSync(caFiles(trust).bundle, 'utf8'),
            method,
            path,
            agent: false,
            ...(input.signal ? { signal: input.signal } : {}),
            headers: {
              host,
              ...(input.token ? { authorization: `token ${input.token}` } : {}),
              ...(text !== undefined ? { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) } : {}),
              ...input.headers,
            },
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

    return { workspaceId: m.workspaceId, token: m.token, machine: m, launch, agentEnv, run, request, proxyUrl, tlsPort: egress.tlsPort, httpPort: egress.httpPort };
  }

  /** The phone's open merge card (it catches up from the journal). */
  async function mergeCard(pr: number, client: CloudClient = phone): Promise<HostCard> {
    for (let i = 0; i < 100; i++) {
      await client.catchUp();
      const card = client.state.cards.find((c) => c.kind === 'merge' && !c.resolvedBy && c.fields.pr === pr);
      if (card) return card;
      await sleep(50);
    }
    throw new Error(`no merge card for #${pr}`);
  }

  const audits = (event: string) => stack.host.store.audit().filter((a) => a.event === event);
  /** The reasons of every audited refusal. */
  const refusals = () => audits('github-refused').map((a) => String(a.data.reason));

  return {
    fake,
    stack,
    mac,
    phone,
    workspaces,
    machine,
    mergeCard,
    audits,
    refusals,
    egressRefused,
    carriedDirect,
    clock,
    hooks,
    dir,
    trust,
    async close() {
      for (const c of cleanup) await c();
      await workspaces.close();
      await stack.close();
      await fake.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export type GithubEnv = Awaited<ReturnType<typeof startGithubEnv>>;
