import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { ResolvedMcpServer } from '../store/mcp-servers.js';
import { buildClaudeSdkQueryOptions, withSideboardSdkServer } from './claude-query-options.js';
import { claudeRegisteredMcpLaunch } from './registered-mcp.js';

/**
 * The Claude Agent SDK inlines `mcpServers` into `--mcp-config <json>` on the
 * child's command line. Registered servers ride a separate `--mcp-config` file
 * of `${VAR}` references instead: intercept the SDK's spawn and check argv.
 */

const registered: ResolvedMcpServer[] = [
  { id: 'a', name: 'everything', transport: 'stdio', command: 'npx', args: ['-y', 'x'], env: { API_TOKEN: 'vault-stdio-777' } },
  { id: 'b', name: 'docs', transport: 'http', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer vault-header-888' } },
];

function fakeProcess() {
  const events = new EventEmitter();
  const proc = {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    killed: false,
    exitCode: null as number | null,
    kill: () => true,
    on: (e: string, l: (...a: unknown[]) => void) => events.on(e, l),
    once: (e: string, l: (...a: unknown[]) => void) => events.once(e, l),
    off: (e: string, l: (...a: unknown[]) => void) => events.off(e, l),
  };
  setTimeout(() => {
    proc.stdout.end();
    proc.exitCode = 1;
    events.emit('exit', 1, null);
  }, 20);
  return proc;
}

describe('Claude SDK launch argv', () => {
  it('carries no registered vault value; the registered file is passed by path', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'sb-sdk-argv-'));
    try {
      const reg = claudeRegisteredMcpLaunch(registered, cwd);
      const sdk = (await import('@anthropic-ai/claude-agent-sdk')) as unknown as {
        query: (input: { prompt: string; options: Record<string, unknown> }) => AsyncIterable<unknown>;
      };
      const options = buildClaudeSdkQueryOptions(
        {
          cwd,
          claudePath: '/usr/bin/claude',
          permissionMode: 'acceptEdits',
          allowedTools: ['Read'],
          mcpConfigFile: reg.configPath!,
        },
        withSideboardSdkServer({ sideboard: { type: 'stdio', command: 'node', args: ['mcp.js'] } }, {
          type: 'stdio',
          command: 'node',
          args: ['rpc.js'],
        }),
        new AbortController(),
      );
      let spawned: { args: string[]; env: Record<string, string | undefined> } | null = null;
      options.spawnClaudeCodeProcess = (opts: { args: string[]; env: Record<string, string | undefined> }) => {
        spawned = opts;
        return fakeProcess();
      };
      options.env = { ...process.env, ...reg.env };
      try {
        for await (const _ of sdk.query({ prompt: 'hi', options })) {
          /* the fake process exits at once */
        }
      } catch {
        /* expected: the fake child exits 1 */
      }
      expect(spawned).not.toBeNull();
      const argv = spawned!.args.join('\n');
      for (const value of ['vault-stdio-777', 'vault-header-888']) expect(argv).not.toContain(value);
      // Both configs reach Claude Code: the SDK's inline one and ours by path.
      const configs = spawned!.args.flatMap((a, i) => (a === '--mcp-config' ? [spawned!.args[i + 1]!] : []));
      expect(configs).toContain(reg.configPath);
      expect(configs.some((c) => c.includes('sideboard'))).toBe(true);
      // The values reach the child only through its env, under the referenced names.
      const file = readFileSync(reg.configPath!, 'utf8');
      const ref = /\$\{(SIDEBOARD_MCP_SECRET_\d+_\d+)\}/.exec(file)![1]!;
      expect(spawned!.env[ref]).toBe('vault-stdio-777');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});
