import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import {
  isInjectedOrchMcpName,
  listUserClaudeMcpServerEntries,
  userCodexConfigPaths,
  userOpencodeConfigPaths,
} from '../agents/orch-mcp-isolation.js';
import { userCursorMcpConfigPath } from '../agents/user-mcp-config.js';
import { projectChildEnv } from '../store/env-scope.js';
import type { McpAppAgent } from './app-agents.js';

/**
 * MCP servers each non-Claude agent loads, converted to the launch shape
 * `parseMcpServerLaunch` reads (`command`/`args`/`env`/`cwd`, or
 * `url`/`headers`/`type`). The MCP Apps host opens its own session from
 * these to read a tool's `ui://` resource. Sideboard / Brightsy entries are
 * injected per turn and never carry a card, so they are left out.
 *
 * `${env:…}` / `{env:…}` / `bearer_token_env_var` resolve against the env an
 * agent turn spawns with (`projectChildEnv`: host env + Settings →
 * Environment for that worktree's project), so a card authenticates the way
 * the agent's own call did.
 */

type Entry = Record<string, unknown>;
type Entries = Record<string, Entry>;

function asObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function readText(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, 'utf8') : null;
  } catch {
    return null;
  }
}

/** JSON with `//` / `/* *\/` comments and trailing commas (OpenCode `.jsonc`). */
export function parseJsonc(text: string): unknown {
  let out = '';
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (ch === '\\') out += text[++i] ?? '';
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
    } else if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      out += '\n';
    } else if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i++;
    } else {
      out += ch;
    }
  }
  try {
    return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1')) as unknown;
  } catch {
    return {};
  }
}

function stringMap(value: unknown, map: (v: string) => string = (v) => v): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const [key, raw] of Object.entries(asObject(value))) {
    if (typeof raw === 'string') out[key] = map(raw);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function stringList(value: unknown, map: (v: string) => string = (v) => v): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string').map(map) : [];
}

function put(out: Entries, name: string, entry: Entry | null): void {
  const key = name.trim();
  if (!key || isInjectedOrchMcpName(key) || !entry) return;
  out[key] = entry;
}

/** `[mcp_servers.<name>]` from a Codex `config.toml`. */
export function codexEntriesFromToml(text: string, env: NodeJS.ProcessEnv = process.env): Entries {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseToml(text) as Record<string, unknown>;
  } catch {
    return {};
  }
  const out: Entries = {};
  for (const [name, raw] of Object.entries(asObject(parsed.mcp_servers))) {
    const s = asObject(raw);
    if (s.enabled === false) continue;
    if (typeof s.command === 'string' && s.command.trim()) {
      const envMap = stringMap(s.env);
      put(out, name, {
        command: s.command,
        args: stringList(s.args),
        ...(envMap ? { env: envMap } : {}),
        ...(typeof s.cwd === 'string' && s.cwd.trim() ? { cwd: s.cwd } : {}),
      });
      continue;
    }
    if (typeof s.url !== 'string' || !s.url.trim()) continue;
    const headers: Record<string, string> = { ...(stringMap(s.http_headers) ?? {}) };
    for (const [header, varName] of Object.entries(stringMap(s.env_http_headers) ?? {})) {
      const value = env[varName];
      if (value) headers[header] = value;
    }
    const bearerVar = typeof s.bearer_token_env_var === 'string' ? s.bearer_token_env_var : '';
    if (bearerVar && env[bearerVar]) headers.Authorization = `Bearer ${env[bearerVar]}`;
    put(out, name, {
      type: 'http',
      url: s.url,
      ...(Object.keys(headers).length > 0 ? { headers } : {}),
    });
  }
  return out;
}

/** Cursor `${env:NAME}`, `${userHome}`, `${workspaceFolder}` interpolation. */
function cursorInterpolate(value: string, home: string, workspace: string, env: NodeJS.ProcessEnv): string {
  return value
    .replace(/\$\{env:([A-Za-z0-9_]+)\}/g, (_m, name: string) => env[name] ?? '')
    .replace(/\$\{userHome\}/g, home)
    .replace(/\$\{workspaceFolder\}/g, workspace);
}

/** `mcpServers` from a Cursor `mcp.json`. */
export function cursorEntriesFromJson(
  raw: unknown,
  home: string,
  workspace: string,
  env: NodeJS.ProcessEnv = process.env,
): Entries {
  const map = (v: string) => cursorInterpolate(v, home, workspace, env);
  const out: Entries = {};
  for (const [name, value] of Object.entries(asObject(asObject(raw).mcpServers))) {
    const s = asObject(value);
    if (s.disabled === true || s.enabled === false) continue;
    if (typeof s.command === 'string' && s.command.trim()) {
      const serverEnv = stringMap(s.env, map);
      put(out, name, {
        command: map(s.command),
        args: stringList(s.args, map),
        ...(serverEnv ? { env: serverEnv } : {}),
        ...(typeof s.cwd === 'string' && s.cwd.trim() ? { cwd: map(s.cwd) } : {}),
      });
      continue;
    }
    if (typeof s.url !== 'string' || !s.url.trim()) continue;
    const headers = stringMap(s.headers, map);
    put(out, name, {
      ...(s.type === 'sse' ? { type: 'sse' } : { type: 'http' }),
      url: map(s.url),
      ...(headers ? { headers } : {}),
    });
  }
  return out;
}

/** OpenCode `{env:NAME}` substitution. */
function opencodeInterpolate(value: string, env: NodeJS.ProcessEnv): string {
  return value.replace(/\{env:([A-Za-z0-9_]+)\}/g, (_m, name: string) => env[name] ?? '');
}

/** `mcp` from an OpenCode `opencode.json(c)`. */
export function opencodeEntriesFromJson(raw: unknown, env: NodeJS.ProcessEnv = process.env): Entries {
  const map = (v: string) => opencodeInterpolate(v, env);
  const out: Entries = {};
  for (const [name, value] of Object.entries(asObject(asObject(raw).mcp))) {
    const s = asObject(value);
    if (s.enabled === false) continue;
    if (s.type === 'local' || Array.isArray(s.command)) {
      const [command, ...args] = stringList(s.command, map);
      if (!command?.trim()) continue;
      const serverEnv = stringMap(s.environment, map);
      put(out, name, { command, args, ...(serverEnv ? { env: serverEnv } : {}) });
      continue;
    }
    if (typeof s.url !== 'string' || !s.url.trim()) continue;
    const headers = stringMap(s.headers, map);
    put(out, name, { type: 'http', url: map(s.url), ...(headers ? { headers } : {}) });
  }
  return out;
}

function projectDirsOf(projectDirs?: string[]): string[] {
  return (projectDirs ?? []).filter((dir) => typeof dir === 'string' && dir.trim());
}

function codexEntries(home: string, env: NodeJS.ProcessEnv, projectDirs?: string[]): Entries {
  const user = userCodexConfigPaths(home).map(readText).find((text) => text != null);
  const out: Entries = user ? codexEntriesFromToml(user, env) : {};
  for (const dir of projectDirsOf(projectDirs)) {
    const text = readText(join(dir, '.codex', 'config.toml'));
    if (text) Object.assign(out, codexEntriesFromToml(text, env));
  }
  return out;
}

function cursorEntries(home: string, env: NodeJS.ProcessEnv, projectDirs?: string[]): Entries {
  const dirs = projectDirsOf(projectDirs);
  const workspace = dirs[dirs.length - 1] ?? '';
  const userPath = home === homedir() ? userCursorMcpConfigPath() : join(home, '.cursor', 'mcp.json');
  const user = readText(userPath);
  const out: Entries = user ? cursorEntriesFromJson(parseJsonc(user), home, workspace, env) : {};
  for (const dir of dirs) {
    const text = readText(join(dir, '.cursor', 'mcp.json'));
    if (text) Object.assign(out, cursorEntriesFromJson(parseJsonc(text), home, workspace, env));
  }
  return out;
}

function opencodeEntries(home: string, env: NodeJS.ProcessEnv, projectDirs?: string[]): Entries {
  const out: Entries = {};
  const paths = [
    ...userOpencodeConfigPaths(home),
    ...projectDirsOf(projectDirs).flatMap((dir) => [join(dir, 'opencode.json'), join(dir, 'opencode.jsonc')]),
  ];
  for (const path of paths) {
    const text = readText(path);
    if (text) Object.assign(out, opencodeEntriesFromJson(parseJsonc(text), env));
  }
  return out;
}

/** ACP turns pass the user's Claude stdio servers (`acpUserStdioServers`). */
function acpEntries(home: string, projectDirs?: string[]): Entries {
  const out: Entries = {};
  for (const [name, entry] of Object.entries(listUserClaudeMcpServerEntries(home, projectDirs))) {
    if (typeof entry.command === 'string' && entry.command.trim()) out[name] = entry;
  }
  return out;
}

/** Servers a non-Claude agent loads for a worktree turn (Claude stays on `listUserClaudeMcpServerEntries`). */
export function agentMcpServerEntries(
  agent: Exclude<McpAppAgent, 'claude'>,
  projectDirs?: string[],
  home = homedir(),
  env: NodeJS.ProcessEnv = projectChildEnv(projectDirs?.[0]),
): Entries {
  if (agent === 'codex') return codexEntries(home, env, projectDirs);
  if (agent === 'cursor') return cursorEntries(home, env, projectDirs);
  if (agent === 'opencode') return opencodeEntries(home, env, projectDirs);
  return acpEntries(home, projectDirs);
}
