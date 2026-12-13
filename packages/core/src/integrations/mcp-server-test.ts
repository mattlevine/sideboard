/**
 * Settings → Connectors → MCP servers → Test: start (stdio) or connect to
 * (Streamable HTTP) one registered server, run `tools/list`, and record
 * connected (N tools), needs sign-in (401/403), or failed. The stored error
 * has every vault value replaced with `***`.
 */
import { homedir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { projectChildEnv } from '../store/env-scope.js';
import {
  listMcpServers,
  recordMcpServerStatus,
  redactMcpSecrets,
  resolveMcpServer,
  type McpServerPublic,
  type McpServerRecord,
  type McpServerTestStatus,
  type ResolvedMcpServer,
} from '../store/mcp-servers.js';

/** `npx -y` may download on the first run. */
const STDIO_TIMEOUT_MS = 90_000;
const HTTP_TIMEOUT_MS = 20_000;

const NEEDS_AUTH = /\b(401|403)\b|unauthori[sz]ed|invalid_token|forbidden|authenticat/i;

/** Env the server gets from an agent of its scope: project env + its own values. */
function stdioEnv(record: McpServerRecord, server: ResolvedMcpServer): Record<string, string> {
  const repo = record.scope.kind === 'project' ? record.scope.repo : null;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(projectChildEnv(repo, server.env))) {
    if (typeof v === 'string') env[k] = v;
  }
  return env;
}

function transportFor(
  record: McpServerRecord,
  server: ResolvedMcpServer,
  stderr: string[],
): Transport {
  if (server.transport === 'http') {
    return new StreamableHTTPClientTransport(new URL(server.url!), {
      requestInit: server.headers ? { headers: server.headers } : undefined,
    });
  }
  const transport = new StdioClientTransport({
    command: server.command!,
    args: server.args ?? [],
    env: stdioEnv(record, server),
    cwd: record.scope.kind === 'project' ? record.scope.repo : homedir(),
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (chunk: Buffer) => {
    stderr.push(chunk.toString('utf8'));
    while (stderr.join('').length > 4000) stderr.shift();
  });
  return transport;
}

/** Connect, list tools, close. Never throws. */
export async function probeMcpServer(
  record: McpServerRecord,
  server: ResolvedMcpServer = resolveMcpServer(record),
  timeoutMs = server.transport === 'http' ? HTTP_TIMEOUT_MS : STDIO_TIMEOUT_MS,
): Promise<McpServerTestStatus> {
  const at = () => new Date().toISOString();
  const stderr: string[] = [];
  const client = new Client({ name: 'sideboard-mcp-test', version: '1.0.0' });
  let timer: NodeJS.Timeout | undefined;
  try {
    const transport = transportFor(record, server, stderr);
    const work = (async () => {
      await client.connect(transport);
      return (await client.listTools()).tools.length;
    })();
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`No answer in ${Math.round(timeoutMs / 1000)}s`)),
        timeoutMs,
      );
    });
    const tools = await Promise.race([work, timeout]);
    return { state: 'connected', tools, at: at() };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const tail = stderr.join('').trim().split('\n').slice(-3).join(' ').trim();
    const error = redactMcpSecrets([message, tail].filter(Boolean).join(' — '), server).slice(0, 500);
    const needsAuth =
      server.transport === 'http' &&
      (err?.constructor?.name === 'UnauthorizedError' || NEEDS_AUTH.test(message));
    return { state: needsAuth ? 'needs-auth' : 'failed', error, at: at() };
  } finally {
    if (timer) clearTimeout(timer);
    await client.close().catch(() => {});
  }
}

/** Settings → Test. Returns the list with this server's new status. */
export async function testMcpServer(id: string): Promise<McpServerPublic[]> {
  const record = listMcpServers().find((s) => s.id === id);
  if (!record) throw new Error('That server no longer exists.');
  return recordMcpServerStatus(id, await probeMcpServer(record));
}
