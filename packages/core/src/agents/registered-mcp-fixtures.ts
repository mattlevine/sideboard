/**
 * Test fixtures for registered remote MCP servers: #566's on-Mac OAuth
 * authorization server + MCP endpoint as the upstream, a browser stand-in that
 * approves on the Mac and follows the redirect, and a plain static-header MCP
 * server. Imported by tests only.
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { startMcpHttpServer, type McpHttpHandle, type McpHttpOptions } from '../mcp/http/http-server.js';
import { listMcpServers } from '../store/mcp-servers.js';
import { readMcpServerOAuth, writeMcpServerOAuth, type McpServerOAuthSecrets } from '../store/mcp-servers-oauth.js';

/** One tool, `whoami`, that answers `upstream:<tag>`. */
export function tinyMcpServer(tag: string): McpServer {
  const server = new McpServer({ name: `upstream-${tag}`, version: '1.0.0' });
  server.tool('whoami', 'Say which upstream answered.', { note: z.string().optional() }, async () => ({
    content: [{ type: 'text', text: `upstream:${tag}` }],
  }));
  return server;
}

/** #566's HTTP MCP server with its OAuth authorization server, serving {@link tinyMcpServer}. */
export function startOAuthUpstream(extra: Partial<McpHttpOptions> = {}): Promise<McpHttpHandle> {
  return startMcpHttpServer({ createMcpServer: async () => tinyMcpServer('oauth'), ...extra });
}

/**
 * The person's browser: load the consent page, approve on the Mac, follow the
 * wait page to the loopback redirect, and load it (as the browser would).
 */
export async function browserApproves(h: McpHttpHandle, authUrl: string): Promise<void> {
  const page = await fetch(authUrl, { redirect: 'manual' });
  if (page.status !== 200) throw new Error(`authorize page: ${page.status} ${await page.text()}`);
  const cookie = (page.headers.get('set-cookie') ?? '').split(';')[0]!;
  const [pending] = h.auth.listPending();
  h.auth.approve(pending!.code);
  const wait = await fetch(`${h.origin}/authorize/wait?code=${pending!.code}`, { headers: { cookie }, redirect: 'manual' });
  const location = wait.headers.get('location');
  if (!location) throw new Error(`wait page: ${wait.status}`);
  await (await fetch(location)).text();
}

/** A stateless MCP endpoint that answers only with `x-api-key: <key>`. */
export async function startStaticKeyUpstream(key: string): Promise<{ url: string; seen: string[]; close(): Promise<void> }> {
  const seen: string[] = [];
  const http: Server = createServer((req, res) => {
    seen.push(String(req.headers['x-api-key'] ?? ''));
    if (req.headers['x-api-key'] !== key) {
      res.writeHead(401, { 'www-authenticate': 'Bearer realm="static"' }).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const server = tinyMcpServer('static');
      res.on('close', () => void transport.close().then(() => server.close()));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      void server.connect(transport).then(() => transport.handleRequest(req, res, body));
    });
  });
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`,
    seen,
    close: () => new Promise<void>((resolve) => http.close(() => resolve())),
  };
}

/** An isolated store with two registered projects (repo A and repo B). */
export function isolatedStore(): { dataDir: string; repoA: string; repoB: string; cleanup(): void } {
  const dataDir = mkdtempSync(join(tmpdir(), `sb-mcp-proxy-${randomUUID().slice(0, 8)}-`));
  const repoA = join(dataDir, 'alpha');
  const repoB = join(dataDir, 'beta');
  mkdirSync(join(repoA, '.git'), { recursive: true });
  mkdirSync(join(repoB, '.git'), { recursive: true });
  writeFileSync(
    join(dataDir, 'workspaces.json'),
    JSON.stringify([
      { path: repoA, name: 'alpha', addedAt: '2026-12-01T00:00:00.000Z' },
      { path: repoB, name: 'beta', addedAt: '2026-12-01T00:00:00.000Z' },
    ]),
  );
  return { dataDir, repoA, repoB, cleanup: () => rmSync(dataDir, { recursive: true, force: true }) };
}

/** Change a signed-in server's stored tokens (a short expiry, a bad endpoint), as the current sign-in. */
export function patchSignIn(id: string, patch: (secrets: McpServerOAuthSecrets) => McpServerOAuthSecrets): void {
  const record = listMcpServers().find((s) => s.id === id)!;
  const written = writeMcpServerOAuth(id, patch(readMcpServerOAuth(record)!), {
    url: record.url!,
    version: record.oauth?.version ?? null,
  });
  if (!written) throw new Error('patchSignIn: write refused');
}
