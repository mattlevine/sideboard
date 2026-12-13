/**
 * Launch shapes for Settings → Connectors → MCP servers (store/mcp-servers.ts).
 * Each workspace agent gets the servers its project allows, alongside
 * Sideboard's own MCP: the store refuses the `sideboard` / Brightsy names, and
 * every merge lets an injected entry win. Values stay off argv — Claude reads
 * them from its 0600 temp `--mcp-config`, Codex and OpenCode from the process
 * env, Cursor from the stdin request.
 */
import { projectEnvSlug, registeredRepoRoot } from '../store/env-scope.js';
import { resolveMcpServersFor, type ResolvedMcpServer } from '../store/mcp-servers.js';
import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import type { Thread } from '../types/thread.js';

/**
 * Enabled registered servers for this chat's project. Orchestration and Global
 * chats get none (they stay injected-only and read `list_mcp_servers`).
 */
export function registeredMcpServersForThread(
  thread: Pick<Thread, 'sourceType' | 'repoPath' | 'worktreePath'>,
): ResolvedMcpServer[] {
  if (isOrchestratorThread(thread)) return [];
  try {
    return resolveMcpServersFor(() => registeredRepoRoot(thread.repoPath || thread.worktreePath));
  } catch {
    return [];
  }
}

/** `mcpServers` entries in the mcp.json shape Claude Code, Cursor's SDK, and ACP read. */
export function mcpJsonEntries(
  servers: ResolvedMcpServer[],
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const s of servers) {
    out[s.name] =
      s.transport === 'http'
        ? { type: 'http', url: s.url, ...(s.headers ? { headers: s.headers } : {}) }
        : {
            type: 'stdio',
            command: s.command,
            ...(s.args ? { args: s.args } : {}),
            ...(s.env ? { env: s.env } : {}),
          };
  }
  return out;
}

/** OpenCode `mcp.<name>` entries for `OPENCODE_CONFIG_CONTENT`. */
export function opencodeRegisteredMcp(
  servers: ResolvedMcpServer[],
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const s of servers) {
    out[s.name] =
      s.transport === 'http'
        ? { type: 'remote', url: s.url, enabled: true, ...(s.headers ? { headers: s.headers } : {}) }
        : {
            type: 'local',
            command: [s.command!, ...(s.args ?? [])],
            enabled: true,
            ...(s.env ? { environment: s.env } : {}),
          };
  }
  return out;
}

/**
 * Keys Codex itself must keep from its own env. A server value for one of
 * these rides `-c` instead of the forwarded env (it is not a secret).
 */
const CODEX_PROCESS_ENV = new Set([
  'PATH',
  'HOME',
  'USER',
  'SHELL',
  'TMPDIR',
  'LANG',
  'NODE_OPTIONS',
  'CODEX_HOME',
]);

/**
 * Codex `mcp_servers.<name>.*` overrides plus the env that carries values.
 * Codex 0.175 deprecates `-c` for unknown keys; `mcp_servers` is a known
 * table. Stdio values are forwarded by name (`env_vars`), header values by
 * env name (`env_http_headers`), so no secret is on argv and nothing is
 * written under `~/.codex`.
 */
export function codexRegisteredMcpLaunch(
  servers: ResolvedMcpServer[],
): { args: string[]; env: Record<string, string> } {
  const args: string[] = [];
  const env: Record<string, string> = {};
  for (const s of servers) {
    const prefix = `mcp_servers.${s.name}`;
    if (s.transport === 'http') {
      args.push('-c', `${prefix}.url=${JSON.stringify(s.url)}`);
      const headers = Object.entries(s.headers ?? {});
      if (headers.length > 0) {
        const pairs = headers.map(([header, value], i) => {
          const name = `SIDEBOARD_MCP_${projectEnvSlug(s.name)}_H${i}`;
          env[name] = value;
          return `${JSON.stringify(header)} = ${JSON.stringify(name)}`;
        });
        args.push('-c', `${prefix}.env_http_headers={ ${pairs.join(', ')} }`);
      }
    } else {
      args.push('-c', `${prefix}.command=${JSON.stringify(s.command)}`);
      if (s.args?.length) args.push('-c', `${prefix}.args=${JSON.stringify(s.args)}`);
      const forward: string[] = [];
      for (const [key, value] of Object.entries(s.env ?? {})) {
        if (CODEX_PROCESS_ENV.has(key)) {
          args.push('-c', `${prefix}.env.${key}=${JSON.stringify(value)}`);
        } else {
          env[key] = value;
          forward.push(key);
        }
      }
      if (forward.length > 0) args.push('-c', `${prefix}.env_vars=${JSON.stringify(forward)}`);
    }
    // The person registered this server: approve its tools like Sideboard's own
    // (headless exec otherwise cancels MCP calls as "user cancelled").
    args.push('-c', `${prefix}.default_tools_approval_mode="approve"`);
    args.push('-c', `${prefix}.startup_timeout_sec=60`);
  }
  return { args, env };
}
