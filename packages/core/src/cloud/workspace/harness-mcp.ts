import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeRegisteredMcpLaunch, codexRegisteredMcpLaunch, mcpJsonEntries } from '../../agents/registered-mcp.js';
import type { ResolvedMcpServer } from '../../store/mcp-servers.js';

/**
 * One launch's MCP servers, in the shape each harness reads
 * (docs/system/self-hosted-cloud.md §2.6; the same launch helpers the Mac
 * uses for registered servers). Bearer values ride the env only:
 * - Claude: `--mcp-config` with `${SIDEBOARD_MCP_SECRET_…}` references. The
 *   Mac's helper writes that file; here it is read back from a private temp
 *   directory (never the volume) and passed inline, because uid `agent`
 *   cannot read a file uid `sideboard` owns, and the config holds no value;
 * - Codex: `-c mcp_servers.…` overrides and `env_http_headers`;
 * - anything else (the test recorder): `SIDEBOARD_MCP_JSON`, the mcp.json shape.
 */
export function harnessMcp(harness: string, servers: ResolvedMcpServer[]): { args: string[]; env: Record<string, string>; names?: string[] } {
  if (servers.length === 0) return { args: [], env: {} };
  if (harness === 'claude') {
    const dir = mkdtempSync(join(tmpdir(), 'sb-mcp-'));
    try {
      const launch = claudeRegisteredMcpLaunch(servers, dir);
      const config = launch.configPath ? readFileSync(launch.configPath, 'utf8') : '';
      return { args: config ? ['--mcp-config', config] : [], env: launch.env, names: launch.names };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  if (harness === 'codex') return codexRegisteredMcpLaunch(servers, new Set());
  return { args: [], env: { SIDEBOARD_MCP_JSON: JSON.stringify({ mcpServers: mcpJsonEntries(servers) }) } };
}
