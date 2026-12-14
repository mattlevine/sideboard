/**
 * Settings → Connectors → MCP servers → Test: start (stdio) or connect to
 * (Streamable HTTP) one registered server, run `tools/list`, and record
 * connected (N tools), needs sign-in (401/403), or failed. The stored error
 * has every vault value replaced with `***`. A signed-in remote server is
 * tested with its OAuth token, refreshed first when it is about to expire.
 */
import { homedir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { withTimeout } from '../agents/turn-trace.js';
import { projectChildEnv } from '../store/env-scope.js';
import { mcpOAuthSecretValues, readMcpServerOAuth } from '../store/mcp-servers-oauth.js';
import { fetchWithSignIn } from './mcp-server-fetch.js';
import {
  listMcpServers,
  mcpServerFingerprint,
  recordMcpServerStatus,
  redactMcpSecrets,
  resolveMcpServer,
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
  onStderr: (text: string) => void,
): Transport {
  if (server.transport === 'http') {
    // As the proxy calls it: static headers, the sign-in's token, one refresh on a 401.
    return new StreamableHTTPClientTransport(new URL(server.url!), {
      fetch: (url, init) => fetchWithSignIn(record.id, url, init),
    });
  }
  const transport = new StdioClientTransport({
    command: server.command!,
    args: server.args ?? [],
    env: stdioEnv(record, server),
    cwd: record.scope.kind === 'project' ? record.scope.repo : homedir(),
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (chunk: Buffer) => onStderr(chunk.toString('utf8')));
  return transport;
}

/** Raw stderr kept for the error; redaction runs on it before anything is cut for display. */
const STDERR_KEEP = 64_000;

/**
 * Last lines of a server's stderr, safe to store. Redaction runs before the
 * text is shortened. When the raw buffer was already cut at its head, the
 * first `longest value` characters are dropped too: a value straddling that
 * cut would survive as a fragment the redaction cannot recognize.
 */
export function stderrTailForError(raw: string, cut: boolean, server: ResolvedMcpServer): string {
  const values = [...Object.values(server.env ?? {}), ...Object.values(server.headers ?? {})];
  const longest = Math.max(0, ...values.map((v) => encodeURIComponent(v).length));
  const safe = redactMcpSecrets(cut ? raw.slice(longest) : raw, server);
  return safe.trim().split('\n').slice(-3).join(' ').trim();
}

const at = () => new Date().toISOString();

/** Connect, list tools, close. Never throws. */
async function probeMcpServer(record: McpServerRecord): Promise<McpServerTestStatus> {
  if (record.oauth?.state === 'needs-auth') {
    return { state: 'needs-auth', error: record.oauth.error ?? 'Sign in again (Connect).', at: at() };
  }
  const server = resolveMcpServer(record);
  let stderr = '';
  let stderrCut = false;
  const client = new Client({ name: 'sideboard-mcp-test', version: '1.0.0' });
  try {
    const transport = transportFor(record, server, (text) => {
      stderr += text;
      if (stderr.length > STDERR_KEEP) {
        stderr = stderr.slice(-STDERR_KEEP);
        stderrCut = true;
      }
    });
    const timeoutMs = server.transport === 'http' ? HTTP_TIMEOUT_MS : STDIO_TIMEOUT_MS;
    const tools = await withTimeout(
      (async () => {
        await client.connect(transport);
        let count = 0;
        let cursor: string | undefined;
        for (let page = 0; page < 100; page++) {
          const res = await client.listTools(cursor ? { cursor } : undefined);
          count += res.tools.length;
          cursor = res.nextCursor;
          if (!cursor) break;
        }
        return count;
      })(),
      timeoutMs,
      'MCP server',
    );
    return { state: 'connected', tools, at: at() };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const tail = stderrTailForError(stderr, stderrCut, server);
    // Tokens and the client secret too: the one Test started with, and any refreshed during it.
    const now = listMcpServers().find((s) => s.id === record.id);
    const oauthValues = [...mcpOAuthSecretValues(readMcpServerOAuth(record)), ...mcpOAuthSecretValues(now ? readMcpServerOAuth(now) : null)];
    const error = redactMcpSecrets([message, tail].filter(Boolean).join(' — '), server, oauthValues).slice(0, 500);
    const needsAuth =
      server.transport === 'http' &&
      (err?.constructor?.name === 'UnauthorizedError' ||
        [401, 403].includes((err as { code?: unknown })?.code as number) ||
        NEEDS_AUTH.test(message));
    return { state: needsAuth ? 'needs-auth' : 'failed', error, at: at() };
  } finally {
    await client.close().catch(() => {});
  }
}

/** Settings → Test. Returns the list with this server's new status. */
export async function testMcpServer(id: string): Promise<McpServerRecord[]> {
  const record = listMcpServers().find((s) => s.id === id);
  if (!record) throw new Error('That server no longer exists.');
  // Edited while the test ran: the result is dropped (recordMcpServerStatus).
  const fingerprint = mcpServerFingerprint(record);
  return recordMcpServerStatus(id, await probeMcpServer(record), fingerprint);
}
