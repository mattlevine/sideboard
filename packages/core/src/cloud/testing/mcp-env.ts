import { expect } from 'vitest';
import { makeApproval, signApproval, type ApprovalAsk, type SignedApproval } from '../approvals.js';
import { pushSecrets, type PushItem } from '../client/client-flows.js';
import type { HostCard } from '../client/client-state.js';
import type { CloudClient } from '../client/cloud-client.js';
import { mcpArgsSha256, type CloudMcpServerValue } from '../mcp-item.js';
import { opFingerprint } from '../op-envelope.js';
import type { ResolvedMcpServer } from '../../store/mcp-servers.js';
import { fetchLaunchEnv } from '../workspace/host-link.js';
import { startSniProxy } from '../workspace/sni-proxy.js';
import { startWorkspaces, type TestMachine } from './workspace-stack.js';
import { canary, startCloudStack, until, type CloudStack } from './cloud-stack.js';
import { addPhone, approveAsOwner } from './flows.js';
import { startMcpUpstream, type McpUpstream } from './mcp-upstream.js';

/**
 * The S3 test environment (docs/system/self-hosted-cloud.md §16 S3), on S2's
 * real path: a real relay, cloud host, owner Mac and phone; two MCP upstreams
 * on loopback (servers `srv-a` in `/repo/a` and `srv-b` in `/repo/b`); S2's
 * 8791 router (pinned TLS, machine tokens) with this slice's broker installed
 * as `host.mcp`; workspace machines `ws_alpha001` (`/repo/a`) and `ws_beta00001` (`/repo/b`),
 * each with its own egress proxy, which is the only way an agent reaches
 * `mcp.sideboard.internal`. Launches come from the router's launch-env route.
 * Tests only.
 */

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One workspace machine: its record, and the origin of its egress proxy (what its agent's `mcp.sideboard.internal` reaches). */
export type EnvMachine = { machine: TestMachine; origin: string };

/** One agent launch from the router's launch-env route. */
export type EnvLaunch = { servers: ResolvedMcpServer[]; bearer: string | null; launch: string; end: () => void };

export type Env = {
  stack: CloudStack;
  mac: CloudClient;
  phone: CloudClient;
  upA: McpUpstream;
  upB: McpUpstream;
  keyA: string;
  keyB: string;
  /** Machine `ws_alpha001`'s proxy origin. */
  origin: string;
  a: EnvMachine;
  b: EnvMachine;
  workspaces: Awaited<ReturnType<typeof startWorkspaces>>;
  close: () => Promise<void>;
  clock: { skew: number };
  /** After a restart (check 8) the host is a new object: S2's router, the broker and the proxies follow it. */
  relisten: () => Promise<void>;
};

let env: Env | null = null;

/** Close the stack the last {@link setup} started (call from afterEach). */
export async function closeEnv(): Promise<void> {
  await env?.close();
  env = null;
}

export function serverItem(serverId: string, project: string, url: string, key: string, version = 1): PushItem {
  const value: CloudMcpServerValue = { v: 1, serverId, name: `issues-${serverId}`, url, headers: { 'x-api-key': key } };
  return { id: `mcp:${serverId}`, project, name: `issues-${serverId}`, kind: 'mcp', version, value: JSON.stringify(value), cloudOnly: true };
}

/** S2's router and workspace manager for the current host, with S3's broker as `host.mcp`, and a proxy per machine. */
export async function wireWorkspaces(stack: CloudStack, ids: { workspaceId: string; machineId: string; token: string; project: string }[] = []) {
  const workspaces = await startWorkspaces(stack, { signIn: false });
  // startWorkspaces plays S3 with S2's test broker; the real one is the host's own.
  stack.host.mcp = stack.host.mcpBroker;
  const proxies: { close(): Promise<void> | void }[] = [];
  const machines: EnvMachine[] = [];
  const add = async (opts: { workspaceId: string; project: string; machineId?: string; token?: string }) => {
    const machine = await workspaces.machine(opts);
    const p = await startSniProxy({ listenHost: '127.0.0.1', tlsPort: 0, httpPort: 0, resolve: async () => [], router: workspaces.target, machineToken: machine.token });
    proxies.push(p);
    const m = { machine, origin: `http://127.0.0.1:${p.httpPort}` };
    machines.push(m);
    return m;
  };
  for (const id of ids) await add(id);
  return {
    workspaces,
    machines,
    add,
    close: async () => {
      for (const p of proxies) await p.close();
      await workspaces.close();
    },
  };
}

/** A launch for this machine through the router's launch-env route (S2's real path). */
export async function launchOn(e: Pick<Env, 'workspaces' | 'stack'>, m: EnvMachine, chatId = 'c'): Promise<EnvLaunch> {
  // Not as Claude: no workspace host is connected here to report the taint marker, which the sign-in needs.
  const out = await fetchLaunchEnv(e.workspaces.target, m.machine.token, { workspaceId: m.machine.workspaceId, chatId, harness: 'command' });
  const auth = out.mcpServers[0]?.headers?.Authorization ?? null;
  return {
    servers: out.mcpServers,
    bearer: auth ? auth.replace(/^Bearer /, '') : null,
    launch: out.launchId,
    // As the agent exiting does: the router's binding ends, and with it the MCP launch.
    end: () => void e.stack.host.router.bearers.endLaunch(out.launchId, 'exit'),
  };
}

/** A launch on machine `ws_alpha001` (or `ws_beta00001`) of the environment {@link setup} started. */
export function launchIn(which: 'a' | 'b' = 'a', chatId = 'c'): Promise<EnvLaunch> {
  if (!env) throw new Error('setup() first');
  return launchOn(env, env[which], chatId);
}

export async function setup(): Promise<Env> {
  const clock = { skew: 0 };
  const stack = await startCloudStack();
  await stack.startHost({ mcpAskMs: 20_000, now: () => Date.now() + clock.skew });
  await until(() => stack.host.relayMerged, 5000, 'merged');
  const { mac, result } = await approveAsOwner(stack);
  expect(result.ok).toBe(true);
  await until(() => !stack.host.hold, 5000, 'attested');
  const phone = await addPhone(stack, mac);
  const keyA = canary();
  const keyB = canary();
  const upA = await startMcpUpstream({ key: keyA, name: 'a' });
  const upB = await startMcpUpstream({ key: keyB, name: 'b' });
  const pushed = await pushSecrets(mac, [serverItem('srv-a', '/repo/a', upA.url, keyA), serverItem('srv-b', '/repo/b', upB.url, keyB)]);
  expect(pushed.stored).toEqual(['mcp:srv-a', 'mcp:srv-b']);
  let wired = await wireWorkspaces(stack);
  const a = await wired.add({ workspaceId: 'ws_alpha001', project: '/repo/a' });
  const b = await wired.add({ workspaceId: 'ws_beta00001', project: '/repo/b' });
  const e: Env = {
    stack,
    mac,
    phone,
    upA,
    upB,
    keyA,
    keyB,
    clock,
    a,
    b,
    workspaces: wired.workspaces,
    get origin() {
      return e.a.origin;
    },
    close: async () => {
      await wired.close();
      await upA.close();
      await upB.close();
      await stack.close();
    },
    relisten: async () => {
      const ids = [e.a, e.b].map((m) => ({ workspaceId: m.machine.workspaceId, machineId: m.machine.machineId, token: m.machine.token, project: m.machine.boot.project }));
      await wired.close();
      wired = await wireWorkspaces(stack, ids);
      [e.a, e.b] = wired.machines as [EnvMachine, EnvMachine];
      e.workspaces = wired.workspaces;
    },
  };
  env = e;
  return e;
}

export const audits = (stack: CloudStack, event: string) => stack.host.store.audit().filter((a) => a.event === event);

/** The phone's copy of the open mcp-write card for this tool (it catches up from the journal). */
export async function cardFor(phone: CloudClient, tool: string, args: Record<string, unknown>): Promise<HostCard> {
  const want = mcpArgsSha256(args);
  for (let i = 0; i < 80; i++) {
    await phone.catchUp();
    const card = phone.state.cards.find((c) => c.kind === 'mcp-write' && !c.resolvedBy && c.fields.tool === tool && c.fields.argsSha256 === want);
    if (card) return card;
    await sleep(50);
  }
  throw new Error(`no mcp-write card for ${tool}`);
}

/** Present a signed answer as an operation from this device's session (what the outbox sends). */
export function present(client: CloudClient, signed: SignedApproval) {
  const principal = client.device.publicKey;
  const payload = signed as unknown as Record<string, unknown>;
  return client.request(
    { type: 'op', opId: signed.payload.nonce, kind: 'approval', target: 'host', principal, payload, fp: opFingerprint({ kind: 'approval', target: 'host', principal, payload }), createdAt: Date.now() },
    ['op-result', 'held'],
  );
}

/** The person's answer, signed by `secretKey`, for exactly these ask fields. */
export function signAnswer(stack: CloudStack, secretKey: string, ask: ApprovalAsk, decision: 'allow' | 'deny' = 'allow'): SignedApproval {
  return signApproval(secretKey, makeApproval({ ask, host: stack.host.identity.publicKey, boot: stack.host.boot, decision, now: Date.now() }));
}

export const askOf = (card: HostCard) => ({ kind: card.kind, askId: card.askId, ...card.fields }) as ApprovalAsk;
export const rpcError = (body: Record<string, unknown> | null) => body?.error as { code: number; message: string } | undefined;

