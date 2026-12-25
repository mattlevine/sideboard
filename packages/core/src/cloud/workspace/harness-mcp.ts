import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeRegisteredMcpLaunch, codexRegisteredMcpLaunch, mcpJsonEntries, opencodeRegisteredMcp } from '../../agents/registered-mcp.js';
import type { ResolvedMcpServer } from '../../store/mcp-servers.js';
import { isCloudHarnessId } from '../harnesses.js';

/**
 * One launch's MCP servers, in the shape each harness reads
 * (docs/system/self-hosted-cloud.md §2.6; the same launch helpers the Mac
 * uses for registered servers). Bearer values ride the env only:
 * - Claude: `--mcp-config` with `${SIDEBOARD_MCP_SECRET_…}` references. The
 *   Mac's helper writes that file; here it is read back from a private temp
 *   directory (never the volume) and passed inline, because uid `agent`
 *   cannot read a file uid `sideboard` owns, and the config holds no value;
 * - Codex: `-c mcp_servers.…` overrides and `env_http_headers`;
 * - OpenCode: `OPENCODE_CONFIG_CONTENT`, an inline config holding only these servers;
 * - Copilot, Antigravity and Cursor take them in the runner's request (isolated-runner-turn.ts), Brightsy
 *   through its own launch (H5): nothing here;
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
  if (harness === 'opencode') return { args: [], env: { OPENCODE_CONFIG_CONTENT: JSON.stringify({ mcp: opencodeRegisteredMcp(servers) }) }, names: servers.map((s) => s.name) };
  if (isCloudHarnessId(harness)) return { args: [], env: {}, names: servers.map((s) => s.name) };
  return { args: [], env: { SIDEBOARD_MCP_JSON: JSON.stringify({ mcpServers: mcpJsonEntries(servers) }) } };
}
