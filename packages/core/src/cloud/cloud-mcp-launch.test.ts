import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { harnessMcp } from './workspace/harness-mcp.js';
import { MCP_ID, stubMcpBroker } from './host/mcp-broker.js';

/**
 * A launch's MCP servers reach the harness through the Mac's own launch
 * helpers, with the bearer only in the env (docs/system/self-hosted-cloud.md
 * §2.6); and the stub `host.mcp` before S3's broker.
 */
const servers = [{ id: 'srv-1', name: 'linear', transport: 'http' as const, url: 'http://mcp.sideboard.internal/mcp/srv-1', headers: { Authorization: 'Bearer sbmcp_SECRET' } }];

describe('MCP for a cloud launch', () => {
  it('Claude gets an inline --mcp-config of references, with the bearer only in its env', () => {
    const { args, env } = harnessMcp('claude', servers);
    expect(args[0]).toBe('--mcp-config');
    const config = JSON.parse(args[1]!) as { mcpServers: Record<string, { url: string; headers: Record<string, string> }> };
    expect(config.mcpServers.linear!.url).toBe('http://mcp.sideboard.internal/mcp/srv-1');
    expect(config.mcpServers.linear!.headers.Authorization).toMatch(/^\$\{SIDEBOARD_MCP_SECRET_0_0\}$/);
    expect(args.join(' ')).not.toContain('sbmcp_SECRET');
    expect(Object.values(env)).toEqual(['Bearer sbmcp_SECRET']);
  });

  it('Codex gets -c overrides and env_http_headers; nothing for an empty launch', () => {
    const { args, env } = harnessMcp('codex', servers);
    expect(args.join(' ')).toContain('url="http://mcp.sideboard.internal/mcp/srv-1"');
    expect(args.join(' ')).not.toContain('sbmcp_SECRET');
    expect(Object.values(env)).toContain('Bearer sbmcp_SECRET');
    expect(harnessMcp('claude', [])).toEqual({ args: [], env: {} });
  });

  it('the stub broker gives no servers and refuses every request: 401 audited, 503 Retry-After 30 in hold', async () => {
    const audit: string[] = [];
    let held = false;
    const stub = stubMcpBroker({ audit: (e, d) => audit.push(`${e}:${d.status}`), admission: () => (held ? { allow: false, reason: 'held', retryAfter: 30 } : { allow: true }) });
    expect((await stub.beginLaunch({ workspace: 'ws_a', launch: 'ln_a', project: '/a' })).servers).toEqual([]);
    const answer = () => {
      const out: { status?: number; headers?: Record<string, string> } = {};
      const res = { writeHead: (s: number, h: Record<string, string>) => Object.assign(out, { status: s, headers: h }), end: () => {} } as unknown as ServerResponse;
      void stub.handle({ resume: () => {} } as unknown as IncomingMessage, res, { workspace: 'ws_a' });
      return out;
    };
    expect(answer().status).toBe(401);
    held = true;
    expect(answer()).toMatchObject({ status: 503, headers: { 'retry-after': '30' } });
    expect(audit).toEqual(['router-refused:401']);
  });

  it('ids signed into mcp-write approvals', () => {
    expect(MCP_ID.test('ws_AbC-1_2')).toBe(true);
    expect(MCP_ID.test('ln_x:y.z')).toBe(true);
    expect(MCP_ID.test('ws a')).toBe(false);
    expect(MCP_ID.test('x'.repeat(129))).toBe(false);
  });
});
