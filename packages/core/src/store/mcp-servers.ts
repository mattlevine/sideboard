/**
 * Settings → Connectors → MCP servers: servers the person registers once, for
 * every agent Sideboard launches (docs/system/architecture.md, Registered MCP
 * servers). The list lives in `mcp-servers.json` and never holds a value:
 * stdio env values and HTTP header values go to `mcp-server-secrets.json`,
 * encrypted with the vault key (secure-file.ts, same as `secrets.json`), keyed
 * by server id. A separate file because `saveAppSettings` rewrites
 * `secrets.json` from the settings it holds. A project server is owned by one registered
 * repo path, the same owner rule Settings → Environment uses (env-scope.ts):
 * only that repo's agents get it, and an orphaned owner reaches nobody.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';
import { readSecureJson, writeSecureJson } from './secure-file.js';

export type McpServerTransport = 'stdio' | 'http';
/** `all`: every project (and Global chats). `project`: agents of that registered repo only. */
export type McpServerScope = { kind: 'all' } | { kind: 'project'; repo: string };

export interface McpServerTestStatus {
  state: 'connected' | 'needs-auth' | 'failed';
  tools?: number;
  error?: string;
  /** ISO time of the test. */
  at: string;
}

/** What `mcp-servers.json` stores. Env / header values are in the vault. */
export interface McpServerRecord {
  id: string;
  name: string;
  enabled: boolean;
  scope: McpServerScope;
  transport: McpServerTransport;
  command?: string;
  args?: string[];
  url?: string;
  envKeys?: string[];
  headerKeys?: string[];
  status?: McpServerTestStatus;
}

/** Safe for the renderer, logs, and `list_mcp_servers`: key names only. */
export type McpServerPublic = McpServerRecord;

/** A server ready to launch: values filled from the vault. */
export interface ResolvedMcpServer {
  id: string;
  name: string;
  transport: McpServerTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
}

/** One env or header row from the editor. `value` omitted keeps the stored value. */
export interface McpServerSecretInput {
  key: string;
  value?: string;
}

export interface McpServerInput {
  id?: string;
  name: string;
  enabled?: boolean;
  scope: McpServerScope;
  transport: McpServerTransport;
  command?: string;
  args?: string[];
  url?: string;
  env?: McpServerSecretInput[];
  headers?: McpServerSecretInput[];
}

type VaultEntry = { env?: Record<string, string>; headers?: Record<string, string> };

const NAME_RE = /^[A-Za-z0-9_-]{1,48}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_KEY_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;

export function mcpServersPath(): string {
  return join(appDataDir(), 'mcp-servers.json');
}

const repoKey = (path: string) => path.trim().replace(/\/+$/, '');

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((v): v is string => typeof v === 'string');
  return out.length > 0 ? out : undefined;
}

function normalizeScope(raw: unknown): McpServerScope | null {
  const s = raw as { kind?: unknown; repo?: unknown } | null;
  if (s?.kind === 'all') return { kind: 'all' };
  if (s?.kind === 'project' && typeof s.repo === 'string' && s.repo.trim()) {
    return { kind: 'project', repo: repoKey(s.repo) };
  }
  return null;
}

function normalizeStatus(raw: unknown): McpServerTestStatus | undefined {
  const s = raw as Partial<McpServerTestStatus> | null;
  if (!s || !['connected', 'needs-auth', 'failed'].includes(s.state as string)) return undefined;
  return {
    state: s.state!,
    ...(typeof s.tools === 'number' ? { tools: s.tools } : {}),
    ...(typeof s.error === 'string' && s.error ? { error: s.error.slice(0, 500) } : {}),
    at: typeof s.at === 'string' ? s.at : new Date(0).toISOString(),
  };
}

function normalizeRecord(raw: unknown): McpServerRecord | null {
  const r = raw as Partial<McpServerRecord> | null;
  if (!r || typeof r.id !== 'string' || typeof r.name !== 'string') return null;
  const scope = normalizeScope(r.scope);
  const transport = r.transport === 'http' ? 'http' : r.transport === 'stdio' ? 'stdio' : null;
  if (!scope || !transport || !NAME_RE.test(r.name)) return null;
  const status = normalizeStatus(r.status);
  return {
    id: r.id,
    name: r.name,
    enabled: r.enabled !== false,
    scope,
    transport,
    ...(transport === 'stdio' && typeof r.command === 'string' ? { command: r.command } : {}),
    ...(transport === 'stdio' && stringList(r.args) ? { args: stringList(r.args) } : {}),
    ...(transport === 'http' && typeof r.url === 'string' ? { url: r.url } : {}),
    ...(stringList(r.envKeys) && transport === 'stdio' ? { envKeys: stringList(r.envKeys) } : {}),
    ...(stringList(r.headerKeys) && transport === 'http'
      ? { headerKeys: stringList(r.headerKeys) }
      : {}),
    ...(status ? { status } : {}),
  };
}

/** Registered servers, in the order the person added them. No values. */
export function listMcpServers(): McpServerPublic[] {
  let raw: { servers?: unknown[] } | null = null;
  try {
    raw = JSON.parse(readFileSync(mcpServersPath(), 'utf8')) as { servers?: unknown[] };
  } catch {
    raw = null;
  }
  const out: McpServerRecord[] = [];
  for (const entry of raw?.servers ?? []) {
    const rec = normalizeRecord(entry);
    if (rec) out.push(rec);
  }
  return out;
}

function writeMcpServers(servers: McpServerRecord[]): void {
  writePrivateFile(mcpServersPath(), `${JSON.stringify({ servers }, null, 2)}\n`);
}

export function mcpServerSecretsPath(): string {
  return join(appDataDir(), 'mcp-server-secrets.json');
}

function stringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.trim() && typeof value === 'string' && value) out[key.trim()] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function vaultEntries(): Record<string, VaultEntry> {
  const raw = readSecureJson<Record<string, unknown>>(mcpServerSecretsPath());
  const out: Record<string, VaultEntry> = {};
  for (const [id, entry] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    const e = (entry ?? {}) as { env?: unknown; headers?: unknown };
    const env = stringRecord(e.env);
    const headers = stringRecord(e.headers);
    if (env || headers) out[id] = { ...(env ? { env } : {}), ...(headers ? { headers } : {}) };
  }
  return out;
}

function saveVaultEntry(id: string, entry: VaultEntry | null): void {
  const next = vaultEntries();
  if (entry && (entry.env || entry.headers)) next[id] = entry;
  else delete next[id];
  writeSecureJson(mcpServerSecretsPath(), next);
}

/** Names Sideboard injects itself. A registered server never takes them. */
export function isReservedMcpServerName(name: string): boolean {
  const n = name.trim().toLowerCase();
  return n === 'sideboard' || n === 'brightsy' || n.startsWith('brightsy_');
}

function mergeSecrets(
  rows: McpServerSecretInput[] | undefined,
  stored: Record<string, string> | undefined,
  keyRe: RegExp,
  label: string,
): Record<string, string> | undefined {
  if (!rows) return undefined;
  const out: Record<string, string> = {};
  for (const row of rows) {
    const key = row.key.trim();
    if (!key) continue;
    if (!keyRe.test(key)) throw new Error(`Invalid ${label} name: ${key}`);
    const value = row.value ?? stored?.[key];
    if (value != null && value !== '') out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Add (no id) or edit a server. Env / header rows replace the stored set;
 * a row without a value keeps the value already in the vault.
 */
export function saveMcpServer(input: McpServerInput): McpServerPublic[] {
  const servers = listMcpServers();
  const name = input.name.trim();
  if (!NAME_RE.test(name)) {
    throw new Error('Name: letters, digits, - and _ only (up to 48).');
  }
  if (isReservedMcpServerName(name)) throw new Error(`"${name}" is reserved for Sideboard.`);
  const id = input.id?.trim() || randomBytes(8).toString('hex');
  const previous = servers.find((s) => s.id === id);
  if (input.id && !previous) throw new Error('That server no longer exists.');
  if (servers.some((s) => s.id !== id && s.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`A server named "${name}" already exists.`);
  }
  const scope = normalizeScope(input.scope);
  if (!scope) throw new Error('Choose All projects or a project.');

  const stored = vaultEntries()[id];
  let record: McpServerRecord;
  let secrets: VaultEntry;
  if (input.transport === 'stdio') {
    const command = input.command?.trim() ?? '';
    if (!command) throw new Error('Command is required.');
    const args = (input.args ?? []).map((a) => a.trim()).filter(Boolean);
    const env = mergeSecrets(input.env, stored?.env, ENV_KEY_RE, 'env');
    secrets = env ? { env } : {};
    record = {
      id,
      name,
      enabled: input.enabled !== false,
      scope,
      transport: 'stdio',
      command,
      ...(args.length > 0 ? { args } : {}),
      ...(env ? { envKeys: Object.keys(env) } : {}),
    };
  } else {
    const url = input.url?.trim() ?? '';
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error('URL must be http:// or https://.');
    }
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('URL must be http:// or https://.');
    }
    const headers = mergeSecrets(input.headers, stored?.headers, HEADER_KEY_RE, 'header');
    secrets = headers ? { headers } : {};
    record = {
      id,
      name,
      enabled: input.enabled !== false,
      scope,
      transport: 'http',
      url,
      ...(headers ? { headerKeys: Object.keys(headers) } : {}),
    };
  }
  // Keep the last test result only when nothing that changes the launch moved.
  const sameLaunch =
    previous &&
    JSON.stringify({ ...previous, status: undefined, enabled: true }) ===
      JSON.stringify({ ...record, enabled: true }) &&
    JSON.stringify(stored ?? {}) === JSON.stringify(secrets);
  if (sameLaunch && previous?.status) record.status = previous.status;

  saveVaultEntry(id, secrets);
  writeMcpServers(previous ? servers.map((s) => (s.id === id ? record : s)) : [...servers, record]);
  return listMcpServers();
}

export function setMcpServerEnabled(id: string, enabled: boolean): McpServerPublic[] {
  writeMcpServers(listMcpServers().map((s) => (s.id === id ? { ...s, enabled } : s)));
  return listMcpServers();
}

export function removeMcpServer(id: string): McpServerPublic[] {
  writeMcpServers(listMcpServers().filter((s) => s.id !== id));
  saveVaultEntry(id, null);
  return listMcpServers();
}

export function recordMcpServerStatus(id: string, status: McpServerTestStatus): McpServerPublic[] {
  writeMcpServers(listMcpServers().map((s) => (s.id === id ? { ...s, status } : s)));
  return listMcpServers();
}

/** May an agent of `repoRoot` (null: Global chat or unregistered path) get this server? */
export function mcpServerAllowedFor(server: McpServerRecord, repoRoot: string | null): boolean {
  if (!server.enabled) return false;
  if (server.scope.kind === 'all') return true;
  return repoRoot != null && repoKey(server.scope.repo) === repoKey(repoRoot);
}

/** Fill one record's values from the vault. */
export function resolveMcpServer(
  server: McpServerRecord,
  vault: Record<string, VaultEntry> = vaultEntries(),
): ResolvedMcpServer {
  const secrets = vault[server.id] ?? {};
  return {
    id: server.id,
    name: server.name,
    transport: server.transport,
    ...(server.command ? { command: server.command } : {}),
    ...(server.args ? { args: server.args } : {}),
    ...(server.url ? { url: server.url } : {}),
    ...(secrets.env && server.transport === 'stdio' ? { env: { ...secrets.env } } : {}),
    ...(secrets.headers && server.transport === 'http' ? { headers: { ...secrets.headers } } : {}),
  };
}

/** Enabled servers an agent of `repoRoot` gets, with values. */
export function resolveMcpServersFor(repoRoot: string | null): ResolvedMcpServer[] {
  const allowed = listMcpServers().filter((s) => mcpServerAllowedFor(s, repoRoot));
  if (allowed.length === 0) return [];
  const vault = vaultEntries();
  return allowed.map((s) => resolveMcpServer(s, vault));
}

/** Replace every stored value in `text` with `***` (test errors, logs). */
export function redactMcpSecrets(text: string, server: ResolvedMcpServer): string {
  let out = text;
  for (const value of [...Object.values(server.env ?? {}), ...Object.values(server.headers ?? {})]) {
    if (value.length >= 4) out = out.split(value).join('***');
    const bare = value.replace(/^Bearer\s+/i, '');
    if (bare !== value && bare.length >= 4) out = out.split(bare).join('***');
  }
  return out;
}
