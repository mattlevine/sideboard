import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { listMcpServers, saveMcpServer } from '../store/mcp-servers.js';
import { stderrTailForError, testMcpServer } from './mcp-server-test.js';

const require = createRequire(import.meta.url);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'sb-mcp-probe-'));
  vi.stubEnv('SIDEBOARD_APP_DATA', dir);
  vi.stubEnv('SIDEBOARD_SECRET_VAULT', 'plain');
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(dir, { recursive: true, force: true });
});

function fixtureServer(): string {
  const file = join(dir, 'fixture.cjs');
  const mcp = require.resolve('@modelcontextprotocol/sdk/server/mcp.js');
  const stdio = require.resolve('@modelcontextprotocol/sdk/server/stdio.js');
  writeFileSync(
    file,
    `const { McpServer } = require(${JSON.stringify(mcp)});
const { StdioServerTransport } = require(${JSON.stringify(stdio)});
const s = new McpServer({ name: 'fixture', version: '1' });
if (process.env.FIXTURE_TOKEN !== 'tok-probe') { console.error('bad token'); process.exit(2); }
s.tool('one', 'first', async () => ({ content: [] }));
s.tool('two', 'second', async () => ({ content: [] }));
s.connect(new StdioServerTransport());
`,
  );
  return file;
}

function add(input: Parameters<typeof saveMcpServer>[0]): string {
  return saveMcpServer(input).find((s) => s.name === input.name)!.id;
}

describe('stderrTailForError', () => {
  const server = { id: 'x', name: 'x', transport: 'stdio' as const, command: 'x', env: { TOKEN: 'SECRETVALUE123' } };

  it('redacts before shortening, so a value straddling the cut leaves no fragment', () => {
    // The 64 KB raw buffer was cut inside the value: only its tail survived at the head.
    const raw = `VALUE123 still here\n${'x'.repeat(30)}\nfailed: bad thing`;
    const out = stderrTailForError(raw, true, server);
    expect(out).not.toMatch(/VALUE123|ALUE|123/);
    expect(out).toContain('failed: bad thing');
  });

  it('redacts a whole value anywhere when nothing was cut', () => {
    expect(stderrTailForError('boom SECRETVALUE123 boom', false, server)).toBe('boom *** boom');
  });
});

describe('testMcpServer', () => {
  it('starts a stdio server with its vault env and counts its tools', async () => {
    const id = add({
      name: 'fixture',
      scope: { kind: 'all' },
      transport: 'stdio',
      command: process.execPath,
      args: [fixtureServer()],
      env: [{ key: 'FIXTURE_TOKEN', value: 'tok-probe' }],
    });
    const [server] = await testMcpServer(id);
    expect(server!.status).toMatchObject({ state: 'connected', tools: 2 });
    expect(listMcpServers()[0]!.status?.state).toBe('connected');
  }, 30_000);

  it('counts every page of tools/list', async () => {
    const file = join(dir, 'paged.cjs');
    const server = require.resolve('@modelcontextprotocol/sdk/server/index.js');
    const stdio = require.resolve('@modelcontextprotocol/sdk/server/stdio.js');
    const types = require.resolve('@modelcontextprotocol/sdk/types.js');
    writeFileSync(
      file,
      `const { Server } = require(${JSON.stringify(server)});
const { StdioServerTransport } = require(${JSON.stringify(stdio)});
const { ListToolsRequestSchema } = require(${JSON.stringify(types)});
const s = new Server({ name: 'paged', version: '1' }, { capabilities: { tools: {} } });
const tool = (n) => ({ name: 't' + n, inputSchema: { type: 'object' } });
s.setRequestHandler(ListToolsRequestSchema, async (req) =>
  req.params && req.params.cursor === 'p2'
    ? { tools: [tool(3)] }
    : { tools: [tool(1), tool(2)], nextCursor: 'p2' });
s.connect(new StdioServerTransport());
`,
    );
    const id = add({ name: 'paged', scope: { kind: 'all' }, transport: 'stdio', command: process.execPath, args: [file] });
    const [result] = await testMcpServer(id);
    expect(result!.status).toMatchObject({ state: 'connected', tools: 3 });
  }, 30_000);

  it('reports a missing command as failed', async () => {
    const id = add({
      name: 'missing',
      scope: { kind: 'all' },
      transport: 'stdio',
      command: join(dir, 'no-such-binary'),
    });
    const [server] = await testMcpServer(id);
    expect(server!.status?.state).toBe('failed');
    expect(server!.status?.error).toBeTruthy();
  }, 30_000);

  it('never stores a vault value that the server printed', async () => {
    const id = add({
      name: 'leaky',
      scope: { kind: 'all' },
      transport: 'stdio',
      command: process.execPath,
      args: ['-e', 'console.error("token=" + process.env.LEAKY_TOKEN); process.exit(1)'],
      env: [{ key: 'LEAKY_TOKEN', value: 'leak-me-789' }],
    });
    const [server] = await testMcpServer(id);
    expect(server!.status?.state).toBe('failed');
    expect(JSON.stringify(listMcpServers())).not.toContain('leak-me-789');
  }, 30_000);

  it('reports a 401 from a remote server as needs sign-in', async () => {
    const http: Server = createServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"invalid_token"}');
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const port = (http.address() as { port: number }).port;
    try {
      const id = add({
        name: 'remote',
        scope: { kind: 'all' },
        transport: 'http',
        url: `http://127.0.0.1:${port}/mcp`,
        headers: [{ key: 'Authorization', value: 'Bearer wrong-000' }],
      });
      const [server] = await testMcpServer(id);
      expect(server!.status?.state).toBe('needs-auth');
      expect(server!.status?.error ?? '').not.toContain('wrong-000');
    } finally {
      http.close();
    }
  }, 30_000);
});
