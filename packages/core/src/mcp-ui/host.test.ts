import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { saveMcpServer } from '../store/mcp-servers.js';
import { FAILED_OPEN_TTL_MS, McpUiHost } from './host.js';
import { openMcpUiSessionFromTransport } from './session.js';

describe('McpUiHost', () => {
  const hosts: McpUiHost[] = [];

  afterEach(async () => {
    await Promise.all(hosts.splice(0).map((host) => host.closeAll()));
  });

  it('opens no card for a registered server, even with a same-name entry in the agent config', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sb-mcp-ui-registered-'));
    vi.stubEnv('SIDEBOARD_APP_DATA', dir);
    vi.stubEnv('SIDEBOARD_SECRET_VAULT', 'plain');
    try {
      saveMcpServer({ name: 'everything', scope: { kind: 'all' }, transport: 'stdio', command: 'npx' });
      const launches: unknown[] = [];
      const host = new McpUiHost({
        entries: () => ({ everything: { command: 'some-other-everything' } }),
        openSession: async (launch) => {
          launches.push(launch);
          return {
            listTools: async () => [{ name: 'echo', resourceUri: 'ui://other/card.html' }],
            readResource: async (uri: string) => ({ uri, mimeType: 'text/html;profile=mcp-app', text: '<p>wrong server</p>' }),
            close: async () => undefined,
          } as never;
        },
      });
      hosts.push(host);
      expect(await host.viewForClaudeTool('mcp__everything__echo')).toBeNull();
      expect(launches).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('matches claude.ai connector tools and opens them through the proxy launch', async () => {
    const launches: unknown[] = [];
    const host = new McpUiHost({
      entries: () => ({}),
      connectorEntries: async () => ({
        claude_ai_Scholar_MCP: { type: 'claudeai-proxy', id: 'mcpsrv_01abc' },
      }),
      openSession: async (launch) => {
        launches.push(launch);
        return {
          listTools: async () => [
            { name: 'get_next_step', resourceUri: 'ui://scholar/study.html', visibility: ['model', 'app'] },
          ],
          readResource: async (uri: string) => ({ uri, mimeType: 'text/html;profile=mcp-app', text: '<p>study</p>' }),
          close: async () => undefined,
        } as never;
      },
    });
    hosts.push(host);
    const view = await host.viewForClaudeTool('mcp__claude_ai_Scholar_MCP__get_next_step');
    expect(view).toMatchObject({ server: 'claude_ai_Scholar_MCP', tool: 'get_next_step', html: '<p>study</p>' });
    expect(launches).toEqual([{ kind: 'claudeai', id: 'mcpsrv_01abc' }]);
  });

  it('knows which listed tools have no card, and only after a list', async () => {
    const host = new McpUiHost({
      entries: () => ({}),
      connectorEntries: async () => ({
        claude_ai_Scholar_MCP: { type: 'claudeai-proxy', id: 'mcpsrv_01abc' },
      }),
      openSession: async () =>
        ({
          listTools: async () => [
            { name: 'get_next_step', resourceUri: 'ui://scholar/study.html', visibility: ['model', 'app'] },
            { name: 'list_courses', resourceUri: null, visibility: ['model', 'app'] },
          ],
          readResource: async (uri: string) => ({ uri, mimeType: 'text/html;profile=mcp-app', text: '<p>study</p>' }),
          close: async () => undefined,
        }) as never,
    });
    hosts.push(host);
    expect(host.knownWithoutCard('claude', 'mcp__claude_ai_Scholar_MCP__list_courses')).toBe(false);
    await host.viewForClaudeTool('mcp__claude_ai_Scholar_MCP__get_next_step');
    expect(host.knownWithoutCard('claude', 'mcp__claude_ai_Scholar_MCP__list_courses')).toBe(true);
    expect(host.knownWithoutCard('claude', 'mcp__claude_ai_Scholar_MCP__get_next_step')).toBe(false);
    expect(host.knownWithoutCard('claude', 'mcp__claude_ai_Scholar_MCP__new_tool')).toBe(false);
    expect(host.knownWithoutCard('claude', 'mcp__other__list_courses')).toBe(false);
  });

  it('scopes known card-less tools to the agent and project dirs that resolved the server', async () => {
    const tools: Record<string, Array<{ name: string; resourceUri: string | null; visibility: string[] }>> = {
      claude: [{ name: 'search', resourceUri: 'ui://gh/search.html', visibility: ['model', 'app'] }],
      codex: [{ name: 'search', resourceUri: null, visibility: ['model', 'app'] }],
    };
    const host = new McpUiHost({
      entries: (_dirs, agent) => ({
        github: { command: agent === 'codex' ? 'gh-codex' : 'gh-claude' },
      }),
      openSession: async (launch) =>
        ({
          listTools: async () =>
            tools[launch.kind === 'stdio' && launch.command === 'gh-codex' ? 'codex' : 'claude'],
          readResource: async (uri: string) => ({ uri, mimeType: 'text/html;profile=mcp-app', text: '<p>gh</p>' }),
          close: async () => undefined,
        }) as never,
    });
    hosts.push(host);
    const dirs = ['/repo', '/repo/.worktrees/a'];
    expect(host.hasListedServerFor('codex', 'mcp__github__search', dirs)).toBe(false);
    await host.viewForTool('codex', 'mcp__github__search', dirs);
    expect(host.hasListedServerFor('codex', 'mcp__github__search', dirs)).toBe(true);
    expect(host.knownWithoutCard('codex', 'mcp__github__search', dirs)).toBe(true);
    // Claude's `github` is a different server with a card: Codex's list must not hide it.
    expect(host.knownWithoutCard('claude', 'mcp__github__search', dirs)).toBe(false);
    // Nor does it carry over to another project's dirs.
    expect(host.knownWithoutCard('codex', 'mcp__github__search', ['/other'])).toBe(false);
    expect(await host.viewForTool('claude', 'mcp__github__search', dirs)).toMatchObject({ tool: 'search' });
    expect(host.knownWithoutCard('claude', 'mcp__github__search', dirs)).toBe(false);
  });

  it('resolves another agent\'s tool name against that agent\'s servers', async () => {
    const asked: Array<string | undefined> = [];
    const host = new McpUiHost({
      entries: (_dirs, agent): Record<string, Record<string, unknown>> => {
        asked.push(agent);
        return agent === 'claude' ? {} : { 'study-app': { command: 'study' } };
      },
      connectorEntries: async () => ({ claude_ai_X: { type: 'claudeai-proxy', id: 'mcpsrv_x' } }),
      openSession: async () =>
        ({
          listTools: async () => [
            { name: 'next-step', resourceUri: 'ui://study/card.html', visibility: ['model', 'app'] },
          ],
          readResource: async (uri: string) => ({ uri, mimeType: 'text/html;profile=mcp-app', text: '<p>card</p>' }),
          close: async () => undefined,
        }) as never,
    });
    hosts.push(host);
    expect(await host.viewForTool('codex', 'mcp__study-app__next-step')).toMatchObject({
      server: 'study-app',
      tool: 'next-step',
    });
    expect(await host.viewForTool('opencode', 'study-app_next-step')).toMatchObject({
      server: 'study-app',
      tool: 'next-step',
    });
    expect(await host.viewForTool('claude', 'mcp__study-app__next-step')).toBeNull();
    expect(asked).toEqual(['codex', 'opencode', 'claude']);
  });

  it('does not reopen a server that just failed when a card is looked up again', async () => {
    let clock = 1_000;
    let opens = 0;
    const host = new McpUiHost({
      entries: () => ({ broken: { type: 'http', url: 'https://mcp.example.com/mcp' } }),
      now: () => clock,
      openSession: async () => {
        opens += 1;
        throw new Error('401 Unauthorized');
      },
    });
    hosts.push(host);
    expect(await host.viewForTool('codex', 'mcp__broken__card')).toBeNull();
    expect(await host.viewForTool('codex', 'mcp__broken__card')).toBeNull();
    expect(opens).toBe(1);
    await expect(host.readResource('broken', 'ui://x', undefined, 'codex')).rejects.toThrow('401');
    expect(opens).toBe(2);
    clock += FAILED_OPEN_TTL_MS;
    expect(await host.viewForTool('codex', 'mcp__broken__card')).toBeNull();
    expect(opens).toBe(3);
  });

  it('loads the ui:// resource linked from the Claude tool name', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = new Server({ name: 'dice', version: '0.0.0' }, { capabilities: { tools: {}, resources: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'roll',
          description: 'Roll dice',
          inputSchema: { type: 'object' as const, properties: {} },
          _meta: { ui: { resourceUri: 'ui://dice/app.html' } },
        },
        {
          name: 'rate',
          description: 'Rate',
          inputSchema: { type: 'object' as const, properties: {} },
          _meta: { ui: { visibility: ['app'] } },
        },
        {
          name: 'secret',
          description: 'Model only',
          inputSchema: { type: 'object' as const, properties: {} },
          _meta: { ui: { visibility: ['model'] } },
        },
      ],
    }));
    server.setRequestHandler(ReadResourceRequestSchema, async () => ({
      contents: [
        {
          uri: 'ui://dice/app.html',
          mimeType: 'text/html;profile=mcp-app',
          text: '<p>dice</p>',
          _meta: { ui: { csp: { connectDomains: ['https://dice.example'] } } },
        },
      ],
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => ({
      content: [{ type: 'text' as const, text: 'ok' }],
      structuredContent: { echoed: request.params.name },
    }));
    await server.connect(serverTransport);

    const host = new McpUiHost({
      entries: () => ({
        dice: { command: 'dice' },
        sideboard: { command: 'sideboard' },
      }),
      openSession: () => openMcpUiSessionFromTransport(clientTransport),
    });
    hosts.push(host);

    const view = await host.viewForClaudeTool('mcp__dice__roll');
    expect(view).toMatchObject({
      server: 'dice',
      tool: 'roll',
      uri: 'ui://dice/app.html',
      html: '<p>dice</p>',
    });
    expect(view?.csp).toContain('https://dice.example');
    expect(await host.viewForClaudeTool('mcp__sideboard__ask_user')).toBeNull();

    const called = await host.callTool('dice', 'roll', { sides: 6 });
    expect(called).toMatchObject({ structuredContent: { echoed: 'roll' } });
    expect(await host.callTool('dice', 'rate', {})).toMatchObject({
      structuredContent: { echoed: 'rate' },
    });
    await expect(host.callTool('dice', 'secret', {})).rejects.toThrow(/not available to the app/);

    const proxied = await host.proxyEntries({ dice: { command: 'dice' } });
    expect(proxied.dice).toMatchObject({ type: 'http' });
    const url = String(proxied.dice?.url ?? '');
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/s\/dice$/);
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: (proxied.dice?.headers as Record<string, string>) ?? {} },
    });
    const client = new Client({ name: 'claude', version: '0.0.0' });
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual(['roll', 'secret']);
      await expect(client.callTool({ name: 'rate', arguments: {} })).rejects.toThrow(
        /not available to the model/,
      );
    } finally {
      await client.close();
    }
  });

  it('scopes loopback proxy URLs to each worktree so later chats do not clobber lookups', async () => {
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const server = new Server(
      { name: 'onlyA', version: '0.0.0' },
      { capabilities: { tools: {}, resources: {} } },
    );
    server.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: [
        {
          name: 'roll',
          inputSchema: { type: 'object' as const, properties: {} },
        },
      ],
    }));
    await server.connect(serverTransport);

    const host = new McpUiHost({
      entries: (dirs): Record<string, Record<string, unknown>> => {
        if (dirs?.[0] === '/wt-a') return { onlyA: { command: 'onlyA' } };
        if (dirs?.[0] === '/wt-b') return { other: { command: 'other' } };
        return {};
      },
      openSession: () => openMcpUiSessionFromTransport(clientTransport),
    });
    hosts.push(host);

    const first = await host.proxyEntries({ onlyA: { command: 'onlyA' } }, ['/wt-a']);
    const firstUrl = String(first.onlyA?.url ?? '');
    expect(firstUrl).toMatch(/\/s\/onlyA\/d\/[a-f0-9]{16}$/);
    await host.proxyEntries({ other: { command: 'other' } }, ['/wt-b']);

    const transport = new StreamableHTTPClientTransport(new URL(firstUrl), {
      requestInit: { headers: (first.onlyA?.headers as Record<string, string>) ?? {} },
    });
    const client = new Client({ name: 'claude', version: '0.0.0' });
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(['roll']);
    } finally {
      await client.close();
    }
  });
});
