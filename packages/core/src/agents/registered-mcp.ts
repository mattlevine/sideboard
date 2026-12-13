/**
 * Launch shapes for Settings → Connectors → MCP servers (store/mcp-servers.ts).
 * Each workspace agent gets the servers its project allows, alongside
 * Sideboard's own MCP: the store refuses the `sideboard` / Brightsy names, and
 * every merge lets an injected entry win. Values stay off argv — Claude reads
 * them from its 0600 temp `--mcp-config`, Codex and OpenCode from the process
 * env, Cursor from the stdin request.
 */
import { registeredRepoRoot } from '../store/env-scope.js';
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

/** Codex launch name for a registered server (never merges with a native `mcp_servers.<name>`). */
export function codexRegisteredMcpName(name: string): string {
  return `sb_${name}`;
}

const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Codex `mcp_servers.sb_<name>.*` overrides plus the env that carries values.
 * Codex 0.175 deprecates `-c` for unknown keys; `mcp_servers` is a known
 * table. A registered server gets its own launch name, so a same-name entry in
 * the person's `~/.codex/config.toml` never merges into it. Every value rides
 * a unique env name (`SIDEBOARD_MCP_SECRET_<server>_<n>`): headers through
 * `env_http_headers`; stdio env through `env_vars` plus a `/bin/sh` wrapper
 * that exports each value under the key the server expects. Argv carries only
 * variable references, nothing is written under `~/.codex`, and the
 * `*SECRET*` names match Codex's default shell-environment excludes, so the
 * agent's own shell commands do not inherit them.
 */
export function codexRegisteredMcpLaunch(
  servers: ResolvedMcpServer[],
): { args: string[]; env: Record<string, string> } {
  const args: string[] = [];
  const env: Record<string, string> = {};
  servers.forEach((s, i) => {
    const prefix = `mcp_servers.${codexRegisteredMcpName(s.name)}`;
    const secretName = (n: number) => `SIDEBOARD_MCP_SECRET_${i}_${n}`;
    if (s.transport === 'http') {
      args.push('-c', `${prefix}.url=${JSON.stringify(s.url)}`);
      const headers = Object.entries(s.headers ?? {});
      if (headers.length > 0) {
        const pairs = headers.map(([header, value], n) => {
          env[secretName(n)] = value;
          return `${JSON.stringify(header)} = ${JSON.stringify(secretName(n))}`;
        });
        args.push('-c', `${prefix}.env_http_headers={ ${pairs.join(', ')} }`);
      }
    } else {
      const values = Object.entries(s.env ?? {}).filter(([key]) => SHELL_NAME.test(key));
      if (values.length === 0) {
        args.push('-c', `${prefix}.command=${JSON.stringify(s.command)}`);
        if (s.args?.length) args.push('-c', `${prefix}.args=${JSON.stringify(s.args)}`);
      } else {
        const exports = values.map(([key, value], n) => {
          env[secretName(n)] = value;
          return `export ${key}="$${secretName(n)}"; `;
        });
        const wrapped = ['-c', `${exports.join('')}exec "$@"`, 'sideboard-mcp', s.command!, ...(s.args ?? [])];
        args.push('-c', `${prefix}.command="/bin/sh"`);
        args.push('-c', `${prefix}.args=${JSON.stringify(wrapped)}`);
        args.push('-c', `${prefix}.env_vars=${JSON.stringify(values.map((_, n) => secretName(n)))}`);
      }
    }
    // The person registered this server: approve its tools like Sideboard's own
    // (headless exec otherwise cancels MCP calls as "user cancelled").
    args.push('-c', `${prefix}.default_tools_approval_mode="approve"`);
    args.push('-c', `${prefix}.startup_timeout_sec=60`);
  });
  return { args, env };
}
