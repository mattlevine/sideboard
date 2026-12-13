/**
 * Launch shapes for Settings → Connectors → MCP servers (store/mcp-servers.ts).
 * Each harness gets the servers its project allows, alongside Sideboard's own
 * MCP: a registered server never takes the `sideboard` / Brightsy names, and
 * every merge here lets an injected entry win. Values stay off argv — Claude
 * reads them from its 0600 temp `--mcp-config`, Codex and OpenCode from the
 * process env, Cursor from the stdin request.
 */
import { registeredRepoRoot } from '../store/env-scope.js';
import {
  isReservedMcpServerName,
  resolveMcpServersFor,
  type ResolvedMcpServer,
} from '../store/mcp-servers.js';
import type { Thread } from '../types/thread.js';

/** Enabled registered servers for this chat's project (Global chats: All projects only). */
export function registeredMcpServersForThread(
  thread: Pick<Thread, 'repoPath' | 'worktreePath'>,
): ResolvedMcpServer[] {
  try {
    const root = registeredRepoRoot(thread.repoPath || thread.worktreePath);
    return resolveMcpServersFor(root).filter((s) => !isReservedMcpServerName(s.name));
  } catch {
    return [];
  }
}

/** Claude Code `mcpServers` entries (`--mcp-config` file and the SDK record). */
export function claudeRegisteredMcpEntries(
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

/** Cursor SDK `mcpServers` (stdio and http both supported by `@cursor/sdk`). */
export function cursorRegisteredMcpServers(
  servers: ResolvedMcpServer[],
): Record<string, Record<string, unknown>> {
  return claudeRegisteredMcpEntries(servers);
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

function codexEnvSlug(text: string): string {
  return text.replace(/[^A-Za-z0-9]+/g, '_').replace(/^_|_$/g, '').toUpperCase();
}

/**
 * Codex `mcp_servers.<name>.*` overrides plus the env that carries values.
 * Codex 0.175 deprecates `-c` for unknown keys; `mcp_servers` is a known
 * table. Stdio values are forwarded by name (`env_vars`), header values by
 * env name (`env_http_headers`), so no secret is on argv and nothing is
 * written under `~/.codex`.
 */
export function codexRegisteredMcpLaunch(
  servers: ResolvedMcpServer[],
  taken: ReadonlySet<string> = new Set(),
): { args: string[]; env: Record<string, string> } {
  const args: string[] = [];
  const env: Record<string, string> = {};
  for (const s of servers) {
    if (taken.has(s.name) || !/^[A-Za-z0-9_-]+$/.test(s.name)) continue;
    const prefix = `mcp_servers.${s.name}`;
    if (s.transport === 'http') {
      args.push('-c', `${prefix}.url=${JSON.stringify(s.url)}`);
      const headers = Object.entries(s.headers ?? {});
      if (headers.length > 0) {
        const pairs = headers.map(([header, value], i) => {
          const name = `SIDEBOARD_MCP_${codexEnvSlug(s.name)}_H${i}`;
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

/** Server names for allow lists, minus any an injected server already took. */
export function registeredMcpNames(
  servers: ResolvedMcpServer[],
  taken: Iterable<string> = [],
): string[] {
  const skip = new Set(taken);
  return servers.map((s) => s.name).filter((n) => !skip.has(n));
}

/** Codex launch for one chat: nothing for coordinators, injected names kept. */
export function codexRegisteredMcpForThread(
  thread: Pick<Thread, 'repoPath' | 'worktreePath'>,
  isOrchestrator: boolean,
  injected: Array<{ name: string }>,
): { args: string[]; env: Record<string, string> } {
  if (isOrchestrator) return { args: [], env: {} };
  return codexRegisteredMcpLaunch(
    registeredMcpServersForThread(thread),
    new Set(injected.map((s) => s.name)),
  );
}
