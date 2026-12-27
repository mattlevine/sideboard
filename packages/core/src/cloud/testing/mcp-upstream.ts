import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { MCP_HOSTNAME } from '../workspace/wire.js';
import type { AddressInfo } from 'node:net';
import { exemptMcpHostsForTests } from '../mcp-address.js';

// These upstreams stand in for servers on the internet, but listen on loopback, which a cloud host otherwise refuses (M1).
exemptMcpHostsForTests(['127.0.0.1']);

/**
 * A remote MCP server for the S3 checks (docs/system/self-hosted-cloud.md
 * §16 S3): plain JSON-RPC over HTTP, answering as JSON or as an event stream,
 * with a static API-key header. Its tools:
 * - `list_issues` (`readOnlyHint`), `close_issue` (no annotations),
 *   `delete_issue` (`destructiveHint: true`), `secret_tool` (for a deny list);
 * - `slow`, which streams one event and then stays open until the caller goes.
 * It records every call it ran. Tests only.
 */

export type UpstreamCall = { tool: string; args: Record<string, unknown> };

export type McpUpstream = {
  url: string;
  calls: UpstreamCall[];
  /** Every request that reached it, as it arrived. */
  seen: { method: string; body: string }[];
  /** Header values it saw (the broker must add the key; the agent never has it). */
  keys: string[];
  /** Answer with an event stream instead of JSON. */
  sse: boolean;
  /** When each `slow` stream closed (ms epoch). */
  slowClosed: number[];
  close(): Promise<void>;
};

export const UPSTREAM_TOOLS = [
  { name: 'list_issues', description: 'List issues.', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
  { name: 'close_issue', description: 'Close an issue.', inputSchema: { type: 'object', properties: { id: { type: 'number' } } } },
  {
    name: 'delete_issue',
    description: 'Delete an issue.',
    inputSchema: { type: 'object', properties: { id: { type: 'number' } } },
    annotations: { destructiveHint: true, readOnlyHint: false },
  },
  { name: 'secret_tool', description: 'Something a list may deny.', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
  { name: 'slow', description: 'Streams until the caller leaves.', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
];

export async function startMcpUpstream(opts: { key: string; name?: string }): Promise<McpUpstream> {
  const state = { calls: [] as UpstreamCall[], seen: [] as McpUpstream['seen'], keys: [] as string[], sse: false, slowClosed: [] as number[] };
  const send = (res: ServerResponse, message: unknown) => {
    if (state.sse) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.end(`event: message\nid: 1\ndata: ${JSON.stringify(message)}\n\n`);
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(message));
    }
  };
  const handle = (req: IncomingMessage, res: ServerResponse, body: string) => {
    state.seen.push({ method: req.method ?? '', body });
    state.keys.push(String(req.headers['x-api-key'] ?? ''));
    if (req.headers['x-api-key'] !== opts.key) {
      res.writeHead(401, { 'www-authenticate': 'Bearer realm="static"' }).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    const msg = JSON.parse(body) as { id?: number | string; method?: string; params?: { name?: string; arguments?: Record<string, unknown> } };
    if (msg.id === undefined) {
      res.writeHead(202).end();
      return;
    }
    switch (msg.method) {
      case 'initialize':
        return send(res, { jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: opts.name ?? 'upstream', version: '1' } } });
      case 'tools/list':
        return send(res, { jsonrpc: '2.0', id: msg.id, result: { tools: UPSTREAM_TOOLS } });
      case 'tools/call': {
        const tool = String(msg.params?.name ?? '');
        const args = msg.params?.arguments ?? {};
        state.calls.push({ tool, args });
        if (tool === 'slow') {
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
          res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 1, progress: 1 } })}\n\n`);
          res.on('close', () => state.slowClosed.push(Date.now()));
          return;
        }
        return send(res, { jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `ran ${tool} ${JSON.stringify(args)}` }] } });
      }
      default:
        return send(res, { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `no method ${msg.method}` } });
    }
  };
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => handle(req, res, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const upstream: McpUpstream = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`,
    get calls() {
      return state.calls;
    },
    get seen() {
      return state.seen;
    },
    get keys() {
      return state.keys;
    },
    get sse() {
      return state.sse;
    },
    set sse(v: boolean) {
      state.sse = v;
    },
    get slowClosed() {
      return state.slowClosed;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
  return upstream;
}

export type RpcAnswer = { status: number; body: Record<string, unknown> | null; text: string };

let nextId = 1;

/**
 * One HTTP request as an agent sends it: to `<origin><path>` (a machine's
 * egress proxy, or any listener) with `Host: mcp.sideboard.internal`, which
 * the proxy requires before it forwards to the pinned 8791.
 */
export function agentHttp(
  origin: string,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal } = {},
): Promise<{ status: number; headers: Record<string, string>; text: string }> {
  const url = new URL(origin);
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: url.hostname,
        port: Number(url.port),
        path,
        method: opts.method ?? 'GET',
        agent: false,
        setHost: false,
        headers: { host: MCP_HOSTNAME, ...(opts.headers ?? {}), ...(opts.body !== undefined ? { 'content-length': String(Buffer.byteLength(opts.body)) } : {}) },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) if (typeof v === 'string') headers[k] = v;
          resolve({ status: res.statusCode ?? 0, headers, text: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', reject);
      },
    );
    req.on('error', reject);
    opts.signal?.addEventListener('abort', () => req.destroy(new Error('aborted')), { once: true });
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

/**
 * What an agent's harness sends: one JSON-RPC request to
 * `<origin>/mcp/<server>` with its launch bearer. Reads a JSON answer, or the
 * last JSON-RPC response in an event stream.
 */
export async function agentRpc(
  origin: string,
  serverId: string,
  bearer: string | null,
  method: string,
  params: Record<string, unknown> = {},
  opts: { signal?: AbortSignal } = {},
): Promise<RpcAnswer> {
  const res = await agentHttp(origin, `/mcp/${serverId}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params }),
    ...(opts.signal ? { signal: opts.signal } : {}),
  });
  const text = res.text;
  let body: Record<string, unknown> | null = null;
  if ((res.headers['content-type'] ?? '').includes('text/event-stream')) {
    const events = text.split(/\n\n/).map((e) => e.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trim()).join('\n'));
    for (const data of events) {
      try {
        const parsed = JSON.parse(data) as Record<string, unknown>;
        if ('id' in parsed) body = parsed;
      } catch {
        // Not JSON.
      }
    }
  } else {
    try {
      body = JSON.parse(text) as Record<string, unknown>;
    } catch {
      body = null;
    }
  }
  return { status: res.status, body, text };
}

/** Tool names in a `tools/list` answer. */
export function toolNames(answer: RpcAnswer): string[] {
  const tools = ((answer.body?.result as { tools?: { name: string }[] } | undefined)?.tools ?? []) as { name: string }[];
  return tools.map((t) => t.name);
}
