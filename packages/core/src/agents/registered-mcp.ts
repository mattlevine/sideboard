/**
 * Launch shapes for Settings → Connectors → MCP servers (store/mcp-servers.ts).
 * Each workspace agent gets the servers its project allows, alongside
 * Sideboard's own MCP: the store refuses the `sideboard` / Brightsy names, and
 * every merge lets an injected entry win. Values stay off argv — Claude reads
 * them from its 0600 temp `--mcp-config`, Codex and OpenCode from the process
 * env, Cursor from the stdin request.
 *
 * Remote servers never reach an agent directly: {@link registeredMcpLaunchForThread}
 * points each at Sideboard's loopback proxy (registered-mcp-proxy.ts) with a
 * per-launch bearer, and the proxy adds the OAuth token and header values. The
 * only "value" an agent gets for a remote server is that bearer.
 */
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { registeredRepoRoot } from '../store/env-scope.js';
import { beginRegisteredMcpLaunch, ensureRegisteredMcpProxy } from './registered-mcp-proxy.js';
import { writePrivateFile } from '../store/private-file.js';
import {
  isReservedMcpServerName,
  resolveMcpServersFor,
  type ResolvedMcpServer,
} from '../store/mcp-servers.js';
import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import type { Thread } from '../types/thread.js';
import { listUserCodexMcpNames } from './orch-mcp-isolation.js';

type ThreadPlace = Pick<Thread, 'sourceType' | 'repoPath' | 'worktreePath'>;

const repoRootOf = (thread: ThreadPlace) => registeredRepoRoot(thread.repoPath || thread.worktreePath);

/**
 * Enabled registered servers for this chat's project. Orchestration and Global
 * chats get none (they stay injected-only and read `list_mcp_servers`). Remote
 * entries carry no header values: launch them with
 * {@link registeredMcpLaunchForThread}, which routes them through the proxy.
 */
export function registeredMcpServersForThread(
  thread: ThreadPlace,
  root: string | null | (() => string | null) = () => repoRootOf(thread),
): ResolvedMcpServer[] {
  if (isOrchestratorThread(thread)) return [];
  try {
    // The store already refuses reserved names; dropping them here too keeps a
    // registered entry from ever reaching a second config file beside Sideboard's.
    return resolveMcpServersFor(root)
      .filter((s) => !isReservedMcpServerName(s.name))
      .map(({ headers: _headers, ...s }) => s);
  } catch {
    return [];
  }
}

export type RegisteredMcpLaunch = {
  servers: ResolvedMcpServer[];
  /** Refuse this launch's bearer from now on. Call when the agent process exits. */
  end: () => void;
};

/**
 * What one agent launch gets: stdio servers as registered (values filled),
 * and each remote server as `<proxy>/mcp/<id>` with this launch's bearer,
 * bound to the chat's project. Call `end` when the process exits.
 */
export async function registeredMcpLaunchForThread(thread: ThreadPlace): Promise<RegisteredMcpLaunch> {
  // At most once per launch, and only when needed: the bearer is bound to the
  // same root the servers were picked for.
  let rootMemo: string | null | undefined;
  const root = () => (rootMemo === undefined ? (rootMemo = repoRootOf(thread)) : rootMemo);
  const servers = registeredMcpServersForThread(thread, root);
  const remote = servers.filter((s) => s.transport === 'http');
  if (remote.length === 0) return { servers, end: () => {} };
  let origin: string;
  try {
    origin = await ensureRegisteredMcpProxy();
  } catch {
    // No proxy, no remote servers: never fall back to handing out credentials.
    return { servers: servers.filter((s) => s.transport !== 'http'), end: () => {} };
  }
  const launch = beginRegisteredMcpLaunch(root(), remote.map((s) => s.id));
  return {
    servers: servers.map((s) =>
      s.transport === 'http'
        ? {
            id: s.id,
            name: s.name,
            transport: 'http',
            url: `${origin}/mcp/${encodeURIComponent(s.id)}`,
            headers: { Authorization: `Bearer ${launch.bearer}` },
          }
        : s,
    ),
    end: launch.end,
  };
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

/**
 * Claude Code launch for registered servers: a 0600 `--mcp-config` file under
 * the worktree's `.context/.sideboard/mcp/`, passed by path, holding only
 * `${SIDEBOARD_MCP_SECRET_<server>_<n>}` references. Claude Code expands them
 * from its own env, so no value is on argv (the SDK would otherwise inline
 * `mcpServers` into `--mcp-config <json>`) or on disk. The caller merges `env`
 * into the turn and deletes `configPath` after it.
 */
export function claudeRegisteredMcpLaunch(
  servers: ResolvedMcpServer[],
  cwd: string,
): { configPath: string | null; env: Record<string, string>; names: string[] } {
  if (servers.length === 0) return { configPath: null, env: {}, names: [] };
  const env: Record<string, string> = {};
  const refs = (values: Record<string, string> | undefined, i: number) => {
    const out: Record<string, string> = {};
    Object.entries(values ?? {}).forEach(([key, value], n) => {
      const name = `SIDEBOARD_MCP_SECRET_${i}_${n}`;
      env[name] = value;
      out[key] = `\${${name}}`;
    });
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const mcpServers: Record<string, Record<string, unknown>> = {};
  servers.forEach((s, i) => {
    const values = refs(s.transport === 'http' ? s.headers : s.env, i);
    mcpServers[s.name] =
      s.transport === 'http'
        ? { type: 'http', url: s.url, ...(values ? { headers: values } : {}) }
        : { type: 'stdio', command: s.command, ...(s.args ? { args: s.args } : {}), ...(values ? { env: values } : {}) };
  });
  const configPath = join(cwd, '.context', '.sideboard', 'mcp', `registered-${randomBytes(8).toString('hex')}.json`);
  writePrivateFile(configPath, `${JSON.stringify({ mcpServers }, null, 2)}\n`);
  return { configPath, env, names: servers.map((s) => s.name) };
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
 * Codex launch name for a registered server: `sb_<name>_<hash of its id>`, so
 * it never merges with a native `mcp_servers.<name>` (or a native `sb_<name>`).
 * When the person's own Codex config already uses that name, the hash grows
 * until it does not.
 */
export function codexRegisteredMcpName(
  server: Pick<ResolvedMcpServer, 'id' | 'name'>,
  native: ReadonlySet<string> = new Set(),
): string {
  const hash = createHash('sha256').update(server.id).digest('hex');
  const taken = new Set([...native].map((n) => n.toLowerCase()));
  for (let len = 6; len < hash.length; len += 2) {
    const name = `sb_${server.name}_${hash.slice(0, len)}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
  return `sb_${server.name}_${hash}`;
}

const SHELL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Codex `mcp_servers.sb_<name>_<hash>.*` overrides plus the env that carries values.
 * Codex 0.175 deprecates `-c` for unknown keys; `mcp_servers` is a known
 * table. A registered server gets its own launch name, so a same-name entry in
 * the person's `~/.codex/config.toml` never merges into it. Every value rides
 * a unique env name (`SIDEBOARD_MCP_SECRET_<server>_<n>`): headers through
 * `env_http_headers`; stdio env through `env_vars` plus a `/bin/sh` wrapper
 * that exports each value under the key the server expects. Argv carries only
 * variable references, and nothing is written under `~/.codex`.
 *
 * Codex passes its whole environment to the agent's shell: its default
 * `*KEY*` / `*SECRET*` / `*TOKEN*` excludes are off (seen on 0.177.4 and
 * 0.180.0). So each name is also set empty in `shell_environment_policy.set`,
 * which merges per name and leaves the person's own policy alone. MCP launch
 * and headers read Codex's environment, not the shell's.
 */
export function codexRegisteredMcpLaunch(
  servers: ResolvedMcpServer[],
  native: ReadonlySet<string> = new Set(listUserCodexMcpNames()),
): { args: string[]; env: Record<string, string> } {
  const args: string[] = [];
  const env: Record<string, string> = {};
  servers.forEach((s, i) => {
    const prefix = `mcp_servers.${codexRegisteredMcpName(s, native)}`;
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
  for (const name of Object.keys(env)) args.push('-c', `shell_environment_policy.set.${name}=""`);
  return { args, env };
}
