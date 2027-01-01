import { PassThrough } from 'node:stream';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { AgentSpawner, AgentSpawnSpec } from '../workspace/agent-spawner.js';

export type Line = Record<string, unknown>;

/** One started "claude": what it was told, what it was answered, and its tools. */
export type Stand = {
  spec: AgentSpawnSpec;
  wrote: Line[];
  /** Ask permission as the CLI does; resolves with the control response. */
  canUseTool(request: Line): Promise<Line>;
  tool(name: string, args?: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  /** Call a tool as the CLI does: the call and its result go into the transcript too. */
  call(name: string, args: Record<string, unknown>): Promise<{ text: string; isError: boolean }>;
  tools(): Promise<string[]>;
  /** It writes these words in its reply. */
  reply(text: string): void;
  finish(): void;
  /** Say `text`, then die as a runner does: a non-zero exit with `error` on stderr. */
  crash(text: string, error: string): void;
};

export function standInSpawner() {
  const started: Stand[] = [];
  const spawner: AgentSpawner = {
    spawn: (spec) => {
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      let done!: (code: number | null) => void;
      const exit = new Promise<number | null>((resolve) => (done = resolve));
      const end = (code: number | null) => {
        if (stdout.writableEnded) return;
        stdout.end();
        stderr.end();
        done(code);
      };
      const wrote: Line[] = [];
      let said = 'ok';
      const waiting = new Map<string, (response: Line) => void>();
      const say = (line: Line) => void stdout.write(`${JSON.stringify(line)}\n`);
      const connect = async () => {
        const config = JSON.parse(spec.argv[spec.argv.lastIndexOf('--mcp-config') + 1]!) as { mcpServers: { sideboard: { url: string } } };
        const client = new Client({ name: 'stand-in', version: '1' });
        await client.connect(new StreamableHTTPClientTransport(new URL(config.mcpServers.sideboard.url), { requestInit: { headers: { Authorization: spec.env.SIDEBOARD_CLOUD_TOOLS_BEARER! } } }));
        return client;
      };
      let ids = 0;
      const invoke = async (name: string, args: Record<string, unknown> = {}) => {
        const client = await connect();
        const result = (await client.callTool({ name, arguments: args }, undefined, { timeout: 30_000 })) as { content: { text: string }[]; isError?: boolean };
        await client.close();
        return { text: result.content[0]!.text, isError: result.isError === true };
      };
      started.push({
        spec,
        wrote,
        canUseTool: (request) => {
          const requestId = `r${++ids}`;
          const answered = new Promise<Line>((resolve) => waiting.set(requestId, resolve));
          say({ type: 'control_request', request_id: requestId, request: { subtype: 'can_use_tool', ...request } });
          return answered;
        },
        tool: invoke,
        call: async (name, args) => {
          const id = `t${++ids}`;
          say({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: `mcp__sideboard__${name}`, input: args }] } });
          const result = await invoke(name, args);
          say({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: result.text, is_error: result.isError }] } });
          return result;
        },
        tools: async () => {
          const client = await connect();
          const names = (await client.listTools()).tools.map((t) => t.name);
          await client.close();
          return names;
        },
        reply: (text) => {
          said = text;
          say({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
        },
        finish: () => {
          // As Claude does: the result repeats what was said.
          say({ type: 'result', subtype: 'success', result: said, session_id: 's1' });
          end(0);
        },
        crash: (text, error) => {
          say({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
          stderr.write(`${error}\n`);
          // After the reader has the line: a turn that said nothing is retried in place, not followed up.
          setTimeout(() => end(1), 50);
        },
      });
      return {
        stdout,
        stderr,
        exit,
        kill: () => end(null),
        write: (text: string) => {
          const line = JSON.parse(text) as Line & { response?: { request_id: string; response: Line } };
          wrote.push(line);
          if (line.response) waiting.get(line.response.request_id)?.(line.response.response);
        },
        endInput: () => {},
      };
    },
    killAll: async () => {},
  };
  return { spawner, started };
}
