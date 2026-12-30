import http from 'node:http';
import type { TLSSocket } from 'node:tls';
import WebSocket from 'ws';
import { connectPinned } from '../identity-tls.js';
import { MACHINE_AUTH_SCHEME, MACHINE_HEADER, ROUTES, type HostToWorkspace, type LaunchEnvRequest, type LaunchEnvResponse, type WorkspaceToHost } from './wire.js';

/**
 * The workspace side of 8791 (docs/system/self-hosted-cloud.md §2.4). Every
 * request first opens TLS and checks the pinned host key (connectPinned);
 * only then is the machine token, a bearer or a body written. Used by the
 * workspace host (uid `sideboard`) and the egress proxy (uid `egress`).
 */

/**
 * Where the router is, and how to prove both ends. Sprites (§21.24): `host` is
 * the link's address and `clientSecretKey` the boot's key from tmpfs.
 */
export type HostTarget = { host: string; port: number; pin: string; onMismatch?: (presented: string | null) => void; clientSecretKey?: string };

export type PinnedResponse = { status: number; headers: http.IncomingHttpHeaders; body: Buffer };

/** One HTTP request over a freshly pinned TLS connection. */
export async function pinnedRequest(
  target: HostTarget,
  req: { method: string; path: string; headers?: Record<string, string>; body?: Buffer | string; timeoutMs?: number },
): Promise<PinnedResponse> {
  const socket = await connectPinned(target);
  return new Promise((resolve, reject) => {
    const r = http.request(
      {
        method: req.method,
        path: req.path,
        headers: { host: 'router.sideboard.internal', ...(req.headers ?? {}) },
        createConnection: () => socket,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          socket.end();
          resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) });
        });
        res.on('error', reject);
      },
    );
    if (req.timeoutMs) r.setTimeout(req.timeoutMs, () => r.destroy(new Error('router request timed out')));
    r.on('error', reject);
    r.end(req.body);
  });
}

/** A pinned TLS socket for a proxied request whose bytes the caller streams itself (the egress proxy). */
export function pinnedSocket(target: HostTarget): Promise<TLSSocket> {
  return connectPinned(target);
}

const machineAuth = (token: string) => ({ authorization: `${MACHINE_AUTH_SCHEME} ${token}` });

export async function fetchLaunchEnv(target: HostTarget, machineToken: string, req: LaunchEnvRequest): Promise<LaunchEnvResponse> {
  const res = await pinnedRequest(target, {
    method: 'POST',
    path: ROUTES.launchEnv,
    headers: { ...machineAuth(machineToken), 'content-type': 'application/json' },
    body: JSON.stringify({ ...req, connections: true } satisfies LaunchEnvRequest),
  });
  const parsed = JSON.parse(res.body.toString('utf8') || '{}') as LaunchEnvResponse & { error?: string };
  if (res.status !== 200) throw Object.assign(new Error(parsed.error ?? `launch env refused (${res.status})`), { status: res.status });
  return parsed;
}

/** §28: the vendor hosts to carry to the cloud host for the connected accounts. A host from before them answers 404: none. */
export async function fetchConnections(target: HostTarget, machineToken: string): Promise<string[]> {
  const res = await pinnedRequest(target, { method: 'GET', path: ROUTES.connections, timeoutMs: 10_000, headers: machineAuth(machineToken) });
  if (res.status === 404) return [];
  if (res.status !== 200) throw new Error(`the cloud host did not say which connections are shared (${res.status})`);
  const hosts = (JSON.parse(res.body.toString('utf8') || '{}') as { hosts?: unknown }).hosts;
  return Array.isArray(hosts) ? hosts.filter((h): h is string => typeof h === 'string') : [];
}

export async function postAudit(target: HostTarget, machineToken: string, events: { event: string; data: Record<string, unknown> }[]): Promise<number> {
  const res = await pinnedRequest(target, {
    method: 'POST',
    path: ROUTES.audit,
    timeoutMs: 10_000,
    headers: { ...machineAuth(machineToken), 'content-type': 'application/json' },
    body: JSON.stringify({ events }),
  });
  return res.status;
}

/** Headers the egress proxy puts on a proxied request: the machine token, never anything the agent sent under that name. */
export function proxiedHeaders(machineToken: string): Record<string, string> {
  return { [MACHINE_HEADER]: machineToken };
}

export type ControlChannel = {
  send(msg: WorkspaceToHost): void;
  onMessage(fn: (msg: HostToWorkspace) => void): void;
  onClose(fn: (code: number) => void): void;
  close(): void;
};

/** The control channel: a WebSocket over a pinned TLS socket, authenticated with the machine token. */
export async function openControl(target: HostTarget, machineToken: string): Promise<ControlChannel> {
  const socket = await connectPinned(target);
  const ws = new WebSocket(`wss://router.sideboard.internal${ROUTES.control}`, {
    headers: machineAuth(machineToken),
    createConnection: () => socket,
    perMessageDeflate: false,
    maxPayload: 1024 * 1024,
  } as WebSocket.ClientOptions);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('unexpected-response', (_req, res) => reject(Object.assign(new Error(`control channel refused (${res.statusCode})`), { status: res.statusCode })));
    ws.once('error', reject);
  });
  const handlers: ((msg: HostToWorkspace) => void)[] = [];
  ws.on('message', (data) => {
    let msg: HostToWorkspace;
    try {
      msg = JSON.parse(String(data)) as HostToWorkspace;
    } catch {
      return;
    }
    for (const h of handlers) h(msg);
  });
  return {
    send: (msg) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
    },
    onMessage: (fn) => handlers.push(fn),
    onClose: (fn) => ws.on('close', (code) => fn(code)),
    close: () => ws.close(),
  };
}
