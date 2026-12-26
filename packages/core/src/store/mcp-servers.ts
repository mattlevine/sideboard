/**
 * Settings → Connectors → MCP servers: servers the person registers once, for
 * every workspace agent Sideboard launches (docs/system/architecture.md,
 * Registered MCP servers). The list lives in `mcp-servers.json` and never holds
 * a value: stdio env values and HTTP header values go to
 * `mcp-server-secrets.json`, encrypted with the vault key (secure-file.ts, same
 * as `secrets.json`), keyed by server id. A separate file because
 * `saveAppSettings` rewrites `secrets.json` from the settings it holds. A
 * project server is owned by one registered repo path, the same owner rule
 * Settings → Environment uses (env-scope.ts): only that repo's agents get it,
 * and an orphaned owner reaches nobody.
 * A remote server's OAuth sign-in: mcp-servers-oauth.ts. Agents never get a
 * token or header value; remote servers reach them through the loopback proxy.
 */
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isInjectedOrchMcpName } from '../agents/orch-mcp-isolation.js';
import { readMcpCloudChoices, toggled, updateMcpCloudChoices } from './mcp-cloud-choices.js';
import { profileRepoKey as repoKey } from './project-profile.js';
import { appDataDir } from './paths.js';
import { writePrivateFile } from './private-file.js';
import { readSecureJson, writeSecureJson } from './secure-file.js';
import { normalizeOAuth, normalizeOAuthSecrets, type McpServerOAuthSecrets, type McpServerOAuthState } from './mcp-servers-oauth.js';

export type { McpServerOAuthSecrets, McpServerOAuthState } from './mcp-servers-oauth.js';

export type McpServerTransport = 'stdio' | 'http';
/** `all`: every project's workspace agents. `project`: agents of that registered repo only. */
export type McpServerScope = { kind: 'all' } | { kind: 'project'; repo: string };

export interface McpServerTestStatus {
  state: 'connected' | 'needs-auth' | 'failed';
  tools?: number;
  error?: string;
  /** ISO time of the test. */
  at: string;
}

/**
 * What `mcp-servers.json` stores, and all the renderer, logs, and
 * `list_mcp_servers` ever see: env / header key names, never values.
 */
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
  /**
   * Which vault entry holds this server's values (`<id>@<version>`). A save
   * with new values writes a new entry first, then flips this in one
   * `mcp-servers.json` write, then prunes the old entry: scope and values
   * change together or not at all.
   */
  secretsVersion?: string;
  status?: McpServerTestStatus;
  /** Remote only: Connect's sign-in. */
  oauth?: McpServerOAuthState;
  /** "This Mac only": never taken to the person's cloud (self-hosted-cloud.md §23.1). Absent: shared. Kept in mcp-cloud-choices.ts, not in the list file. */
  macOnly?: boolean;
}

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
  /** Keep the server off the person's cloud from the start (the add form's This Mac only). */
  macOnly?: boolean;
}

type VaultEntry = {
  env?: Record<string, string>;
  headers?: Record<string, string>;
  oauth?: McpServerOAuthSecrets; // only under an `<id>#oauth@<version>` key
};
export type Vault = Record<string, VaultEntry>;

const NAME_RE = /^[A-Za-z0-9_-]{1,48}$/;
const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const HEADER_KEY_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,128}$/;

export function mcpServersPath(): string {
  return join(appDataDir(), 'mcp-servers.json');
}

export function mcpServerSecretsPath(): string {
  return join(appDataDir(), 'mcp-server-secrets.json');
}

/**
 * Names Sideboard or a harness injects itself (`sideboard`, `sideboard_rpc`,
 * any `sideboard*`, `brightsy` / `brightsy_*`, `claude-in-chrome`,
 * `codex_apps`). A registered server never takes them: refused on save and
 * dropped on load.
 */
export function isReservedMcpServerName(name: string): boolean {
  const n = name.trim().toLowerCase();
  return (
    isInjectedOrchMcpName(n) ||
    n.startsWith('sideboard') ||
    n === 'claude-in-chrome' ||
    n === 'codex_apps'
  );
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value.filter((v): v is string => typeof v === 'string');
  return out.length > 0 ? out : undefined;
}

function stringRecord(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key.trim() && typeof value === 'string' && value) out[key.trim()] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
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

/** One stored row, or null. The only gate on names and transports: callers trust its output. */
function normalizeRecord(raw: unknown): McpServerRecord | null {
  const r = raw as Partial<McpServerRecord> | null;
  if (!r || typeof r.id !== 'string' || typeof r.name !== 'string') return null;
  if (!NAME_RE.test(r.name) || isReservedMcpServerName(r.name)) return null;
  const scope = normalizeScope(r.scope);
  if (!scope || (r.transport !== 'stdio' && r.transport !== 'http')) return null;
  const base = {
    id: r.id,
    name: r.name,
    enabled: r.enabled !== false,
    scope,
    ...(typeof r.secretsVersion === 'string' && /^[a-f0-9]{1,32}$/.test(r.secretsVersion)
      ? { secretsVersion: r.secretsVersion }
      : {}),
  };
  const status = normalizeStatus(r.status);
  const extra = status ? { status } : {};
  if (r.transport === 'http') {
    const headerKeys = stringList(r.headerKeys);
    const oauth = normalizeOAuth(r.oauth);
    return {
      ...base,
      transport: 'http',
      ...(typeof r.url === 'string' ? { url: r.url } : {}),
      ...(headerKeys ? { headerKeys } : {}),
      ...extra,
      ...(oauth ? { oauth } : {}),
    };
  }
  const args = stringList(r.args);
  const envKeys = stringList(r.envKeys);
  return {
    ...base,
    transport: 'stdio',
    ...(typeof r.command === 'string' ? { command: r.command } : {}),
    ...(args ? { args } : {}),
    ...(envKeys ? { envKeys } : {}),
    ...extra,
  };
}

/** Registered servers, in the order the person added them. No values. */
export function listMcpServers(): McpServerRecord[] {
  const path = mcpServersPath();
  if (!existsSync(path)) return [];
  let raw: { servers?: unknown[] } | null = null;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8')) as { servers?: unknown[] };
  } catch {
    return [];
  }
  const out: McpServerRecord[] = [];
  const choices = readMcpCloudChoices();
  for (const entry of raw?.servers ?? []) {
    const rec = normalizeRecord(entry);
    // Unreadable choices: every server stays on this Mac until they can be read.
    if (rec) out.push(!choices || choices.macOnly.includes(rec.id) ? { ...rec, macOnly: true } : rec);
  }
  return out;
}

const changeListeners = new Set<(servers: McpServerRecord[]) => void>();

/** Called after every list write in this process (desktop main pushes it to the renderer). */
export function onMcpServersChanged(listener: (servers: McpServerRecord[]) => void): () => void {
  changeListeners.add(listener);
  return () => changeListeners.delete(listener);
}

/** @internal The one list writer (also mcp-servers-oauth.ts). */
export function writeMcpServers(servers: McpServerRecord[]): McpServerRecord[] {
  const stored = servers.map(({ macOnly: _choice, ...s }) => s);
  writePrivateFile(mcpServersPath(), `${JSON.stringify({ servers: stored }, null, 2)}\n`);
  return tell(servers);
}

/** A listener never fails a write. */
function tell(servers: McpServerRecord[]): McpServerRecord[] {
  for (const listener of changeListeners) Promise.resolve(servers).then(listener).catch(() => {});
  return servers;
}

/** @internal Decrypted vault (also mcp-servers-oauth.ts). Never leaves the host process. */
export function readVault(): Vault {
  const raw = readSecureJson<Record<string, unknown>>(mcpServerSecretsPath());
  const out: Vault = {};
  for (const [id, entry] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    const e = (entry ?? {}) as { env?: unknown; headers?: unknown; oauth?: unknown };
    const env = stringRecord(e.env);
    const headers = stringRecord(e.headers);
    const oauth = normalizeOAuthSecrets(e.oauth);
    if (env || headers || oauth) {
      out[id] = { ...(env ? { env } : {}), ...(headers ? { headers } : {}), ...(oauth ? { oauth } : {}) };
    }
  }
  return out;
}

const hasKeys = (s: McpServerRecord) => Boolean(s.envKeys || s.headerKeys);

/** The vault entry a record points at. */
const vaultKey = (s: Pick<McpServerRecord, 'id' | 'secretsVersion'>) =>
  s.secretsVersion ? `${s.id}@${s.secretsVersion}` : s.id;

/** The vault entry holding a record's OAuth tokens. */
export const oauthVaultKey = (s: Pick<McpServerRecord, 'id' | 'oauth'>) =>
  s.oauth ? `${s.id}#oauth@${s.oauth.version}` : null;

/** Drop vault entries no current record points at (old versions, removed servers, failed saves). */
export function pruneVault(servers: McpServerRecord[], vault: Vault = readVault()): void {
  try {
    const live = new Set([
      ...servers.filter(hasKeys).map(vaultKey),
      ...servers.map(oauthVaultKey).filter((k): k is string => k != null),
    ]);
    const stale = Object.keys(vault).filter((key) => !live.has(key));
    if (stale.length === 0) return;
    for (const key of stale) delete vault[key];
    writeSecureJson(mcpServerSecretsPath(), vault);
  } catch {
    /* best-effort: an unreferenced entry is never resolved */
  }
}

function mergeSecrets(
  rows: McpServerSecretInput[] | undefined,
  stored: Record<string, string> | undefined,
  keyRe: RegExp,
  label: string,
): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const row of rows ?? []) {
    const key = row.key.trim();
    if (!key) continue;
    if (!keyRe.test(key)) throw new Error(`Invalid ${label} name: ${key}`);
    const value = row.value ?? stored?.[key];
    if (value) out[key] = value;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function httpUrl(raw: string | undefined): string {
  const url = raw?.trim() ?? '';
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('URL must be http:// or https://.');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('URL must be http:// or https://.');
  }
  // The URL is stored in plain settings JSON and shown in lists: no credentials in it.
  if (parsed.username || parsed.password) {
    throw new Error('Put credentials in a header, not in the URL (user:pass@).');
  }
  return url;
}

/**
 * Add (no id) or edit a server. Env / header rows replace the stored set;
 * a row without a value keeps the value already in the vault.
 */
export function saveMcpServer(input: McpServerInput): McpServerRecord[] {
  const servers = listMcpServers();
  const name = input.name.trim();
  if (!NAME_RE.test(name)) throw new Error('Name: letters, digits, - and _ only (up to 48).');
  if (isReservedMcpServerName(name)) throw new Error(`"${name}" is reserved for Sideboard.`);
  const id = input.id?.trim() || randomBytes(8).toString('hex');
  const previous = servers.find((s) => s.id === id);
  if (input.id && !previous) throw new Error('That server no longer exists.');
  if (servers.some((s) => s.id !== id && s.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`A server named "${name}" already exists.`);
  }
  const scope = normalizeScope(input.scope);
  if (!scope) throw new Error('Choose All projects or a project.');

  const vault = readVault();
  const stored = previous ? vault[vaultKey(previous)] : undefined;
  // An edit that does not name `enabled` keeps the persisted switch.
  const base = { id, name, enabled: input.enabled ?? previous?.enabled ?? true, scope, ...(input.macOnly || previous?.macOnly ? { macOnly: true } : {}) };
  let record: McpServerRecord;
  let secrets: VaultEntry;
  if (input.transport === 'stdio') {
    const command = input.command?.trim();
    if (!command) throw new Error('Command is required.');
    // Exactly as given: empty and space-padded arguments are meaningful.
    const args = (input.args ?? []).filter((a): a is string => typeof a === 'string');
    const env = mergeSecrets(input.env, stored?.env, ENV_KEY_RE, 'env');
    secrets = env ? { env } : {};
    record = {
      ...base,
      transport: 'stdio',
      command,
      ...(args.length > 0 ? { args } : {}),
      ...(env ? { envKeys: Object.keys(env) } : {}),
    };
  } else {
    const headers = mergeSecrets(input.headers, stored?.headers, HEADER_KEY_RE, 'header');
    secrets = headers ? { headers } : {};
    const url = httpUrl(input.url);
    record = {
      ...base,
      transport: 'http',
      url,
      ...(headers ? { headerKeys: Object.keys(headers) } : {}),
      // Tokens are issued for one resource: a new URL needs a new sign-in.
      ...(previous?.oauth && previous.url === url ? { oauth: previous.oauth } : {}),
    };
  }
  const hasSecrets = Boolean(secrets.env || secrets.headers);
  const sameSecrets = JSON.stringify(stored ?? {}) === JSON.stringify(secrets);
  if (hasSecrets && sameSecrets && previous?.secretsVersion) {
    record.secretsVersion = previous.secretsVersion;
  } else if (hasSecrets) {
    // New values go to a new entry first; the old record keeps pointing at
    // its own entry until the single list write below flips it.
    record.secretsVersion = randomBytes(8).toString('hex');
    vault[vaultKey(record)] = secrets;
    writeSecureJson(mcpServerSecretsPath(), vault);
  }
  // Keep the last test result only when nothing that changes the launch moved.
  const launch = (r: McpServerRecord) =>
    JSON.stringify({ ...r, status: undefined, enabled: true, secretsVersion: undefined, oauth: undefined, macOnly: undefined });
  if (previous?.status && sameSecrets && launch(previous) === launch(record)) {
    record.status = previous.status;
  }
  // Marked before the list names it, so nothing shares it in between.
  if (input.macOnly === true) updateMcpCloudChoices((c) => ({ ...c, macOnly: toggled(c.macOnly, [id], true) }));
  const next = writeMcpServers(
    previous ? servers.map((s) => (s.id === id ? record : s)) : [...servers, record],
  );
  pruneVault(next);
  return next;
}

export function setMcpServerEnabled(id: string, enabled: boolean): McpServerRecord[] {
  return writeMcpServers(listMcpServers().map((s) => (s.id === id ? { ...s, enabled } : s)));
}

/** The This Mac only switch. Off also clears an earlier removal from the cloud: the person wants it there. */
export function setMcpServerMacOnly(id: string, macOnly: boolean): McpServerRecord[] {
  updateMcpCloudChoices((c) => ({ ...c, macOnly: toggled(c.macOnly, [id], macOnly), removed: macOnly ? c.removed : toggled(c.removed, [id], false) }));
  return tell(listMcpServers());
}

/**
 * What a Test exercised: every launch field and vault value, not `enabled` or
 * the last status. A hash, so the vault values never leave this function.
 */
export function mcpServerFingerprint(server: McpServerRecord, vault?: Vault): string {
  // A token refresh during a Test does not make its result stale.
  const { status: _status, enabled: _enabled, oauth: _oauth, macOnly: _macOnly, ...launch } = server;
  const secrets = hasKeys(server) ? (vault ?? readVault())[vaultKey(server)] ?? {} : {};
  return createHash('sha256').update(JSON.stringify([launch, secrets])).digest('hex');
}

/**
 * Store a Test result, unless the server changed (edited, re-scoped, new
 * values) or was removed while the test ran: then the result is stale and the
 * list is returned unchanged.
 */
export function recordMcpServerStatus(
  id: string,
  status: McpServerTestStatus,
  testedFingerprint: string,
): McpServerRecord[] {
  const servers = listMcpServers();
  const current = servers.find((s) => s.id === id);
  if (!current || mcpServerFingerprint(current) !== testedFingerprint) return servers;
  return writeMcpServers(servers.map((s) => (s.id === id ? { ...s, status } : s)));
}

/** List first, then the vault: a failed prune leaves only an unreferenced entry. */
export function removeMcpServer(id: string): McpServerRecord[] {
  const next = writeMcpServers(listMcpServers().filter((s) => s.id !== id));
  pruneVault(next);
  return next;
}

/** Every registered name, lowercased (any scope, enabled or not). */
export function registeredMcpServerNames(): Set<string> {
  return new Set(listMcpServers().map((s) => s.name.toLowerCase()));
}

/** May an agent of `repoRoot` (null: unregistered path) get this server? */
export function mcpServerAllowedFor(server: McpServerRecord, repoRoot: string | null): boolean {
  if (!server.enabled) return false;
  if (server.scope.kind === 'all') return true;
  return repoRoot != null && server.scope.repo === repoKey(repoRoot);
}

/** Fill one record's values from the vault (read only when it has key names). */
export function resolveMcpServer(server: McpServerRecord, vault?: Vault): ResolvedMcpServer {
  const secrets = hasKeys(server) ? (vault ?? readVault())[vaultKey(server)] ?? {} : {};
  return {
    id: server.id,
    name: server.name,
    transport: server.transport,
    ...(server.command ? { command: server.command } : {}),
    ...(server.args ? { args: server.args } : {}),
    ...(server.url ? { url: server.url } : {}),
    ...(secrets.env ? { env: { ...secrets.env } } : {}),
    ...(secrets.headers ? { headers: { ...secrets.headers } } : {}),
  };
}

/**
 * Enabled servers an agent of a path gets, with values. `repoRootOf` runs only
 * when a project-scoped server is enabled; the vault is read only when an
 * allowed server has keys. No registered servers: one `existsSync`.
 */
export function resolveMcpServersFor(
  repoRootOf: string | null | (() => string | null),
): ResolvedMcpServer[] {
  const enabled = listMcpServers().filter((s) => s.enabled);
  if (enabled.length === 0) return [];
  const root = enabled.some((s) => s.scope.kind === 'project')
    ? typeof repoRootOf === 'function'
      ? repoRootOf()
      : repoRootOf
    : null;
  const allowed = enabled.filter((s) => mcpServerAllowedFor(s, root));
  const vault = allowed.some(hasKeys) ? readVault() : {};
  return allowed.map((s) => resolveMcpServer(s, vault));
}

export { redactMcpSecrets, redactValues } from './mcp-redact.js';
