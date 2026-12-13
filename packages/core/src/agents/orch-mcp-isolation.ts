import { existsSync, readFileSync } from 'node:fs';
import { listEnabledClaudePluginMcpServers } from './claude-plugins.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { userClaudeMcpConfigPath, userCursorMcpConfigPath } from './user-mcp-config.js';

/**
 * MCP names Sideboard injects on orchestration turns. User Linear / Gmail / …
 * must not join them — those HTTP connectors hang the first find-work turn.
 */
export function isInjectedOrchMcpName(name: string): boolean {
  const n = name.trim().toLowerCase();
  return n === 'sideboard' || n === 'brightsy' || n.startsWith('brightsy_');
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export function listMcpNamesFromJsonMap(raw: unknown, key: 'mcpServers' | 'mcp'): string[] {
  return Object.keys(asObject(asObject(raw)[key])).filter((n) => n.trim());
}

export function listMcpNamesFromCodexToml(text: string): string[] {
  try {
    const parsed = parseToml(text) as Record<string, unknown>;
    return Object.keys(asObject(parsed.mcp_servers)).filter((n) => n.trim());
  } catch {
    return [];
  }
}

function readJsonObject(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return {};
  }
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
}

export function userCodexConfigPaths(home = homedir()): string[] {
  const paths = [
    join(home, '.codex', 'config.toml'),
    join(home, '.config', 'codex', 'config.toml'),
  ];
  const codexHome = process.env.CODEX_HOME?.trim();
  if (codexHome) paths.unshift(join(codexHome, 'config.toml'));
  return paths;
}

export function userOpencodeConfigPaths(home = homedir()): string[] {
  return [
    join(home, '.config', 'opencode', 'opencode.json'),
    join(home, '.config', 'opencode', 'opencode.jsonc'),
  ];
}

/** User MCP names that must stay off an orchestration turn (not Sideboard / Brightsy). */
export function userMcpNamesToDisable(opts: {
  injectedNames?: Iterable<string>;
  names: Iterable<string>;
}): string[] {
  const keep = new Set(
    [...(opts.injectedNames ?? [])].map((n) => n.trim().toLowerCase()).filter(Boolean),
  );
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of opts.names) {
    const name = raw.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key) || keep.has(key) || isInjectedOrchMcpName(name)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

/** Names from ~/.codex/config.toml (and the XDG path). Does not rewrite those files. */
export function listUserCodexMcpNames(home = homedir()): string[] {
  const names: string[] = [];
  for (const path of userCodexConfigPaths(home)) {
    if (!existsSync(path)) continue;
    names.push(...listMcpNamesFromCodexToml(readText(path)));
  }
  return names;
}

/** Names from ~/.config/opencode/opencode.json. */
export function listUserOpencodeMcpNames(home = homedir()): string[] {
  const names: string[] = [];
  for (const path of userOpencodeConfigPaths(home)) {
    if (!existsSync(path)) continue;
    names.push(...listMcpNamesFromJsonMap(readJsonObject(path), 'mcp'));
  }
  return names;
}

/** Names from ~/.cursor/mcp.json (ambient user layer). */
export function listUserCursorMcpNames(home = homedir()): string[] {
  const cursorPath =
    home === homedir() ? userCursorMcpConfigPath() : join(home, '.cursor', 'mcp.json');
  if (!existsSync(cursorPath)) return [];
  return listMcpNamesFromJsonMap(readJsonObject(cursorPath), 'mcpServers');
}

function userClaudeMcpConfigObject(home = homedir()): Record<string, unknown> {
  const claudePath =
    home === homedir() ? userClaudeMcpConfigPath() : join(home, '.claude.json');
  if (!existsSync(claudePath)) return {};
  return asObject(asObject(readJsonObject(claudePath)).mcpServers);
}

/** Names from ~/.claude.json (`claude mcp add --scope user`). Keys only. */
export function listUserClaudeMcpNames(home = homedir()): string[] {
  return Object.keys(userClaudeMcpConfigObject(home)).filter((n) => n.trim());
}

/**
 * User MCP entries for a worktree Claude turn: enabled Claude Code plugin
 * servers, then ~/.claude.json (minus Sideboard/Brightsy, which are injected).
 * A user entry wins on the same name. `--strict-mcp-config` only loads what we
 * write, so plugin `.mcp.json` servers have to be copied in or their tools
 * and MCP Apps never appear. Orchestrators pass `{}` instead.
 */
export function listUserClaudeMcpServerEntries(
  home = homedir(),
  projectDirs?: string[],
): Record<string, Record<string, unknown>> {
  const out: Record<string, Record<string, unknown>> = {};
  for (const [name, entry] of Object.entries(
    listEnabledClaudePluginMcpServers({ home, projectDirs }),
  )) {
    if (!name || isInjectedOrchMcpName(name)) continue;
    out[name] = entry;
  }
  for (const [rawName, value] of Object.entries(userClaudeMcpConfigObject(home))) {
    const name = rawName.trim();
    if (!name || isInjectedOrchMcpName(name)) continue;
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    out[name] = value as Record<string, unknown>;
  }
  return out;
}

export function toCodexDisableUserMcpArgs(names: string[]): string[] {
  const args: string[] = [];
  for (const name of names) {
    if (!/^[A-Za-z0-9_-]+$/.test(name)) continue;
    args.push('-c', `mcp_servers.${name}.enabled=false`);
  }
  return args;
}

/**
 * Orchestrator-only ChatGPT Apps / plugin isolation (Claude's
 * `--strict-mcp-config` + `ENABLE_CLAUDEAI_MCP_SERVERS=false`).
 * Worktree Codex keeps plugins so a connected PostHog (or other) plugin
 * can run — same as worktree Claude keeping claude.ai connectors.
 * Coordinators still disable Apps + plugins: those attach streamable-HTTP
 * MCP with OAuth, and `AuthRequired` in `codex exec` is fatal (rmcp quits
 * the transport worker). `features.apps=false` is not enough: a
 * plugin-bundled app still loads. Keep injected stdio `mcp_servers`.
 * Do not pass `-c mcp_servers.posthog.enabled=false`: that override
 * creates a stub with no command/url, and Codex fails the whole exec
 * (`invalid transport in mcp_servers.posthog`) even when
 * ~/.codex/config.toml has no PostHog block. A PostHog MCP registered in
 * Settings → Connectors → MCP servers is the fallback when the plugin is not
 * signed in.
 */
export function toCodexUnattendedAppsArgs(): string[] {
  return [
    '-c',
    'features.apps=false',
    '-c',
    'apps._default.enabled=false',
    '-c',
    'apps.posthog.enabled=false',
    '-c',
    'features.plugins=false',
  ];
}
