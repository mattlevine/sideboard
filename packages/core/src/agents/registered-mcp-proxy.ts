/**
 * The loopback proxy every registered remote MCP server reaches agents
 * through (docs/system/architecture.md, Registered MCP servers). An agent's
 * config holds only `http://127.0.0.1:<port>/mcp/<server id>` and a random
 * bearer minted for that launch and bound to its project. On every request
 * the proxy checks the bearer, that the launch is still running, and that the
 * server is still enabled and in that project's scope, then adds the real
 * credentials (OAuth access token, refreshed as needed, and static headers)
 * and forwards. Tokens and header values never leave this process.
 *
 * It listens on 127.0.0.1 in the process that spawns agents (desktop main or
 * `sideboard serve`), on its own port: never on the HTTP connector's origin,
 * which an edge tunnel can expose.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { ReadableStream as NodeWebReadableStream } from 'node:stream/web';
import { bearerToken } from '../edge/protocol.js';
import { fetchWithSignIn, McpAccessWithdrawnError } from '../integrations/mcp-server-fetch.js';
import { startMcpOAuthRefresher } from '../integrations/mcp-server-oauth.js';
import { listMcpServers, mcpServerAllowedFor, onMcpServersChanged, type McpServerRecord } from '../store/mcp-servers.js';

const MAX_BODY_BYTES = 8 * 1024 * 1024;

/** Request headers never forwarded: hop-by-hop, the agent's bearer, and what fetch sets itself. */
const DROP_REQUEST = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'authorization',
  'content-length',
  'accept-encoding',
  'cookie',
  'origin',
]);

/**
 * Response headers never returned: hop-by-hop, encodings fetch already
 * undid, cookies, and `WWW-Authenticate` (it would send the agent to sign in
 * to the real server itself).
 */
const DROP_RESPONSE = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-encoding',
  'content-length',
  'www-authenticate',
  'set-cookie',
]);

type Launch = { repoRoot: string | null; serverIds: ReadonlySet<string> };
/** One request in flight. `signedIn`: it started on an OAuth sign-in, so losing that sign-in ends it. */
type Active = { launchKey: string; serverId: string; signedIn: boolean; abort: AbortController };

const launches = new Map<string, Launch>();
const active = new Set<Active>();
let listening: Promise<{ origin: string; server: Server; unsubscribe: () => void }> | null = null;

const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

function reply(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: message }));
}

/** Is this launch still allowed to reach this server right now? */
function allowed(launch: Launch | undefined, serverId: string, record: McpServerRecord | undefined): string | null {
  if (!launch) return 'This launch has ended.';
  if (!launch.serverIds.has(serverId)) return 'This server is not part of this launch.';
  if (!record || record.transport !== 'http' || !record.url) return 'This MCP server was removed.';
  if (!record.enabled) return 'This MCP server is turned off in Sideboard.';
  if (!mcpServerAllowedFor(record, launch.repoRoot)) return "This MCP server is not available to this chat's project.";
  return null;
}

/** Why this request may no longer reach its server: the grant check plus the sign-in it started on. */
function withdrawn(a: Active, record: McpServerRecord | undefined): string | null {
  const refused = allowed(launches.get(a.launchKey), a.serverId, record);
  if (refused) return refused;
  if (record?.oauth?.state === 'needs-auth') return 'This MCP server needs sign-in.';
  if (a.signedIn && !record?.oauth) return 'This MCP server was disconnected.';
  return null;
}

/** Close requests and streams a disable, removal, re-scope, Disconnect, needs sign-in, or ended launch no longer allows. */
function sweepActive(list: McpServerRecord[]): void {
  if (active.size === 0) return;
  const servers = new Map(list.map((s) => [s.id, s]));
  for (const a of active) if (withdrawn(a, servers.get(a.serverId))) a.abort.abort();
}

async function readBody(req: IncomingMessage): Promise<Buffer | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Request headers the agent sent that may go upstream. */
function forwardHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (DROP_REQUEST.has(key) || value == null) continue;
    headers.set(key, Array.isArray(value) ? value.join(', ') : value);
  }
  return headers;
}

const needsSignIn = (res: ServerResponse, name: string | undefined) =>
  reply(res, 401, `${name ?? 'This server'} needs sign-in: Sideboard → Settings → Connectors → MCP servers → Connect.`);

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  // Agents send no Origin; a browser page probing loopback does.
  if (req.headers.origin) return reply(res, 403, 'Browsers may not use this endpoint.');
  const match = /^\/mcp\/([A-Za-z0-9_-]{1,64})\/?$/.exec((req.url ?? '').split('?')[0] ?? '');
  if (!match) return reply(res, 404, 'Not found.');
  const serverId = match[1]!;
  const bearer = bearerToken(req.headers.authorization);
  const launchKey = bearer ? hashToken(bearer) : '';
  if (!bearer || !launches.has(launchKey)) return reply(res, 401, 'Unknown or ended launch.');

  const record = listMcpServers().find((s) => s.id === serverId);
  const refused = allowed(launches.get(launchKey), serverId, record);
  if (refused || !record) return reply(res, 403, refused ?? 'This MCP server was removed.');
  if (record.oauth?.state === 'needs-auth') return needsSignIn(res, record.name);

  // Registered before the body is read: a withdrawal while it arrives cancels it.
  const abort = new AbortController();
  const entry: Active = { launchKey, serverId, signedIn: record.oauth?.state === 'connected', abort };
  active.add(entry);
  res.on('close', () => {
    active.delete(entry);
    if (!res.writableFinished) abort.abort();
  });
  const body = await readBody(req);
  if (!body) return reply(res, 413, 'Request too large.');
  if (abort.signal.aborted) return reply(res, 403, 'Access to this MCP server was withdrawn.');
  try {
    const upstream = await fetchWithSignIn(
      serverId,
      record.url!,
      {
        method: req.method ?? 'GET',
        headers: forwardHeaders(req),
        ...(body.length > 0 && req.method !== 'GET' && req.method !== 'HEAD' ? { body } : {}),
        redirect: 'manual',
        signal: abort.signal,
      },
      // Right before each send, on the live list: bearer, enabled, scope, sign-in.
      (current) => {
        const why = abort.signal.aborted ? 'Access to this MCP server was withdrawn.' : withdrawn(entry, current);
        if (why) throw new McpAccessWithdrawnError(why);
      },
    );
    if (upstream.status === 401) {
      await upstream.body?.cancel().catch(() => undefined);
      return needsSignIn(res, record.name);
    }
    const headers: Record<string, string> = {};
    upstream.headers.forEach((value, key) => {
      if (!DROP_RESPONSE.has(key)) headers[key] = value;
    });
    res.writeHead(upstream.status, headers);
    res.flushHeaders();
    if (!upstream.body) {
      res.end();
      return;
    }
    const stream = Readable.fromWeb(upstream.body as unknown as NodeWebReadableStream);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  } catch (err) {
    if (err instanceof McpAccessWithdrawnError) return reply(res, 403, err.message);
    reply(res, abort.signal.aborted ? 499 : 502, 'The MCP server could not be reached.');
  }
}

/** Start the proxy once per process; resolves to its origin (`http://127.0.0.1:<port>`). */
export function ensureRegisteredMcpProxy(): Promise<string> {
  if (!listening) {
    listening = new Promise((resolve, reject) => {
      const server = createServer((req, res) => {
        void handle(req, res).catch(() => reply(res, 500, 'Proxy error.'));
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.unref();
        const unsubscribe = onMcpServersChanged(sweepActive);
        startMcpOAuthRefresher();
        resolve({ origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, unsubscribe });
      });
    });
    listening.catch(() => {
      listening = null;
    });
  }
  return listening.then((l) => l.origin);
}

/**
 * Mint a bearer for one agent launch: bound to that chat's project (`null`:
 * an unregistered path, All-projects servers only) and these servers. `end`
 * refuses the bearer from then on and closes its open streams.
 */
export function beginRegisteredMcpLaunch(
  repoRoot: string | null,
  serverIds: Iterable<string>,
): { bearer: string; end: () => void } {
  const bearer = randomBytes(32).toString('base64url');
  const key = hashToken(bearer);
  launches.set(key, { repoRoot, serverIds: new Set(serverIds) });
  return {
    bearer,
    end: () => {
      launches.delete(key);
      for (const a of active) if (a.launchKey === key) a.abort.abort();
    },
  };
}

/** Tests: stop listening and forget every launch. */
export async function closeRegisteredMcpProxy(): Promise<void> {
  const l = await listening?.catch(() => null);
  listening = null;
  launches.clear();
  for (const a of active) a.abort.abort();
  active.clear();
  if (!l) return;
  l.unsubscribe();
  l.server.closeAllConnections?.();
  await new Promise<void>((resolve) => l.server.close(() => resolve()));
}
