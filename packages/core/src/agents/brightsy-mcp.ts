/**
 * MCP tools for a Brightsy turn. Brightsy's server cannot reach a server on
 * this Mac, so the runner connects to each one and offers its tools beside the
 * file and shell tools, named `mcp__<server>__<tool>` as the other agents name
 * them: Sideboard's own MCP, Brightsy's, the servers registered under Settings
 * → Connectors, and the person's `~/.brightsy/mcp.json`.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { BrightsyToolDefinition } from './brightsy-protocol.js';
import type { BrightsyToolOutcome } from './brightsy-local-tools.js';
import type { BrightsyMcpSource, BrightsyMcpToolInfo } from './brightsy-permission.js';

export type BrightsyMcpServerSpec = {
  name: string;
  source: BrightsyMcpSource;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  readonly?: boolean;
};

export type BrightsyMcpSession = {
  definitions: BrightsyToolDefinition[];
  /** Null for a name no connected server offers. */
  info(name: string): BrightsyMcpToolInfo | null;
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<BrightsyToolOutcome>;
  close(): Promise<void>;
};

const CONNECT_TIMEOUT_MS = 60_000;
const CALL_TIMEOUT_MS = 600_000;
const MAX_TOOLS = 256;
const MAX_DESCRIPTION_CHARS = 4_000;
const MAX_SCHEMA_CHARS = 16_000;
const MAX_NAME_CHARS = 64;

function expandEnv(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (all, name: string) => env[name] ?? all);
}

/**
 * The person's own `brightsy mcp add` servers. A checkout's
 * `.brightsy/mcp.json` is left out: repository content must not start a process.
 */
export function readBrightsyUserMcpServers(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): BrightsyMcpServerSpec[] {
  let servers: Record<string, unknown>;
  try {
    const doc = JSON.parse(readFileSync(join(home, '.brightsy', 'mcp.json'), 'utf8')) as {
      mcpServers?: Record<string, unknown>;
    };
    servers = doc.mcpServers ?? {};
  } catch {
    return [];
  }
  const strings = (value: unknown): Record<string, string> | undefined => {
    if (!value || typeof value !== 'object') return undefined;
    return Object.fromEntries(
      Object.entries(value)
        .filter((e): e is [string, string] => typeof e[1] === 'string')
        .map(([k, v]) => [k, expandEnv(v, env)]),
    );
  };
  return Object.entries(servers).flatMap(([name, raw]) => {
    const entry = (raw ?? {}) as Record<string, unknown>;
    const command = typeof entry.command === 'string' ? entry.command : undefined;
    const url = typeof entry.url === 'string' ? expandEnv(entry.url, env) : undefined;
    if (entry.disabled === true || (!command && !url)) return [];
    return [{
      name,
      source: 'user' as const,
      ...(command ? { command } : { url }),
      args: Array.isArray(entry.args) ? entry.args.filter((a): a is string => typeof a === 'string') : undefined,
      env: strings(entry.env),
      headers: strings(entry.headers),
      cwd: typeof entry.cwd === 'string' ? entry.cwd : undefined,
      readonly: entry.readonly === true,
    }];
  });
}

/** `mcp__server__tool`, kept legal and short enough for every provider. */
export function brightsyMcpToolName(server: string, tool: string): string {
  const clean = (value: string) => value.replace(/[^A-Za-z0-9_-]/g, '_');
  const name = `mcp__${clean(server)}__${clean(tool)}`;
  if (name.length <= MAX_NAME_CHARS) return name;
  const hash = createHash('sha256').update(name).digest('hex').slice(0, 8);
  return `${name.slice(0, MAX_NAME_CHARS - 9)}_${hash}`;
}

function transportFor(spec: BrightsyMcpServerSpec, cwd: string, onStderr: (text: string) => void): Transport {
  if (spec.url) {
    return new StreamableHTTPClientTransport(new URL(spec.url), {
      requestInit: { headers: spec.headers ?? {} },
    });
  }
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...spec.env })) {
    if (typeof value === 'string' && !(key === 'ELECTRON_RUN_AS_NODE' && !spec.env?.[key])) env[key] = value;
  }
  const transport = new StdioClientTransport({
    command: spec.command!,
    args: spec.args ?? [],
    env,
    cwd: spec.cwd ?? cwd,
    stderr: 'pipe',
  });
  transport.stderr?.on('data', (chunk: Buffer) => onStderr(chunk.toString('utf8')));
  return transport;
}

function within<T>(work: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function outcomeOf(result: unknown): BrightsyToolOutcome {
  const record = (result ?? {}) as { content?: unknown; structuredContent?: unknown; isError?: unknown };
  const blocks = Array.isArray(record.content) ? (record.content as Array<Record<string, unknown>>) : [];
  const texts: string[] = [];
  const images: string[] = [];
  for (const block of blocks) {
    if (block.type === 'text' && typeof block.text === 'string') texts.push(block.text);
    else if (block.type === 'image' && typeof block.data === 'string') {
      images.push(`data:${String(block.mimeType ?? 'image/png')};base64,${block.data}`);
      texts.push('(Image; it follows.)');
    } else texts.push(JSON.stringify(block));
  }
  if (texts.length === 0 && record.structuredContent != null) texts.push(JSON.stringify(record.structuredContent));
  return {
    content: texts.join('\n'),
    ...(record.isError === true ? { isError: true } : {}),
    ...(images.length ? { images } : {}),
  };
}

/** Connect to every server. One that fails is reported and left out. */
export async function connectBrightsyMcp(
  specs: BrightsyMcpServerSpec[],
  opts: { cwd: string; onError: (server: string, message: string) => void },
): Promise<BrightsyMcpSession> {
  type Entry = { client: Client; info: BrightsyMcpToolInfo; definition: BrightsyToolDefinition };
  const clients: Client[] = [];
  const connected = await Promise.all(
    specs.map(async (spec) => {
      const client = new Client({ name: 'sideboard-brightsy', version: '1.0.0' });
      let stderr = '';
      try {
        const transport = transportFor(spec, opts.cwd, (text) => {
          stderr = (stderr + text).slice(-2_000);
        });
        clients.push(client);
        const tools = await within(
          (async () => {
            await client.connect(transport);
            const found: Awaited<ReturnType<Client['listTools']>>['tools'] = [];
            let cursor: string | undefined;
            for (let page = 0; page < 20; page++) {
              const res = await client.listTools(cursor ? { cursor } : undefined);
              found.push(...res.tools);
              cursor = res.nextCursor;
              if (!cursor) break;
            }
            return found;
          })(),
          CONNECT_TIMEOUT_MS,
          'Connecting',
        );
        return { spec, client, tools };
      } catch (err) {
        const tail = stderr.trim().split('\n').slice(-2).join(' ');
        opts.onError(spec.name, [(err as Error).message, tail].filter(Boolean).join(' — ').slice(0, 400));
        return null;
      }
    }),
  );

  const byName = new Map<string, Entry>();
  for (const server of connected) {
    if (!server) continue;
    for (const tool of server.tools) {
      if (byName.size >= MAX_TOOLS) break;
      const name = brightsyMcpToolName(server.spec.name, tool.name);
      if (byName.has(name)) continue;
      const schema = tool.inputSchema as Record<string, unknown>;
      byName.set(name, {
        client: server.client,
        info: {
          server: server.spec.name,
          tool: tool.name,
          source: server.spec.source,
          readOnly: tool.annotations?.readOnlyHint === true,
          readonlyServer: server.spec.readonly,
        },
        definition: {
          type: 'function',
          function: {
            name,
            description: (tool.description ?? '').slice(0, MAX_DESCRIPTION_CHARS),
            parameters:
              JSON.stringify(schema).length > MAX_SCHEMA_CHARS ? { type: 'object' } : schema,
          },
        },
      });
    }
  }

  return {
    definitions: [...byName.values()].map((e) => e.definition),
    info: (name) => byName.get(name)?.info ?? null,
    async call(name, args, signal) {
      const entry = byName.get(name);
      if (!entry) return { content: `Unknown tool: ${name}`, isError: true };
      try {
        const result = await entry.client.callTool({ name: entry.info.tool, arguments: args }, undefined, {
          signal,
          timeout: CALL_TIMEOUT_MS,
          resetTimeoutOnProgress: true,
        });
        return outcomeOf(result);
      } catch (err) {
        return { content: (err as Error).message, isError: true };
      }
    },
    async close() {
      await within(Promise.allSettled(clients.map((c) => c.close())), 3_000, 'Closing').catch(() => {});
    },
  };
}
