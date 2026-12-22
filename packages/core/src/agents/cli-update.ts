/**
 * Installed vs latest versions of the agent CLIs Sideboard runs, and when a
 * native Claude Code install may update itself. The "latest" lookup hits the
 * npm registry at most once per LATEST_TTL_MS (memory + `cli-versions.json`).
 * See docs/system/architecture.md (Agent CLI updates).
 */
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { run } from '../git/run.js';
import { claudeAutoUpdateEnabled, resolveAgentExecutable } from '../store/app-settings.js';
import { appDataDir } from '../store/paths.js';
import type { AcpHarnessId } from '../types/acp-harness-id.js';
import { ACP_HARNESSES, ACP_HARNESS_IDS, resolveAcpHarnessBin } from './acp-harness.js';
import { ACP_HARNESS_LABELS } from './agent-label.js';
import { whichOnPath } from './install.js';
import { ensureAgentPath, isConductorBundledCli } from './path.js';

export type CliUpdateId = 'claude' | 'codex' | 'opencode' | 'brightsy' | AcpHarnessId;

export interface CliVersionRow {
  id: CliUpdateId;
  label: string;
  /** False when the binary is not on PATH. */
  present: boolean;
  /** Parsed `--version`, or null when missing or unreadable. */
  installed: string | null;
  /** Newest release on the CLI's channel, or null when unknown. */
  latest: string | null;
  outdated: boolean;
  /** Why `latest` is null after a lookup (offline, registry error). */
  lookupError?: string;
}

/** Why Sideboard will not run `claude update` by itself. Null = it will when idle. */
export type ClaudeAutoUpdateBlock =
  | 'isolated-store'
  | 'switch-off'
  | 'claude-setting'
  | 'env'
  | 'not-native'
  | 'failed';

export interface ClaudeUpdateAttempt {
  at: number;
  ok: boolean;
  from: string | null;
  to: string | null;
  message: string;
}

export interface CliVersionsSnapshot {
  rows: CliVersionRow[];
  /** When the latest versions were looked up (ms), or null before the first lookup. */
  checkedAt: number | null;
  claude: { autoUpdate: boolean; block: ClaudeAutoUpdateBlock | null; last: ClaudeUpdateAttempt | null };
  /** Outdated CLIs the person should see: Claude is left out while it will update itself. */
  notice: CliUpdateId[];
}

export const LATEST_TTL_MS = 4 * 60 * 60 * 1000;
/** A failed `claude update` for the same target waits this long before another try. */
export const FAILED_RETRY_MS = 24 * 60 * 60 * 1000;

const SPECS: Array<{ id: CliUpdateId; label: string; npm: string | null }> = [
  { id: 'claude', label: 'Claude Code', npm: '@anthropic-ai/claude-code' },
  { id: 'codex', label: 'Codex', npm: '@openai/codex' },
  { id: 'opencode', label: 'OpenCode', npm: 'opencode-ai' },
  { id: 'brightsy', label: 'Brightsy CLI', npm: '@brightsy/cli' },
  ...ACP_HARNESS_IDS.map((id) => ({
    id,
    label: ACP_HARNESS_LABELS[id],
    npm: ACP_HARNESSES[id].npmPackage ?? null,
  })),
];

export function cliUpdateLabel(id: CliUpdateId): string {
  return SPECS.find((s) => s.id === id)?.label ?? id;
}

/** First `x.y.z[-pre]` in a `--version` line (`codex-cli 0.167.1`, `2.1.322 (Claude Code)`). */
export function parseCliVersion(text: string): string | null {
  return /(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/.exec(text)?.[1] ?? null;
}

/** Semver order; a prerelease sorts before its release. */
export function compareVersions(a: string, b: string): number {
  const [aCore = '', aPre] = a.split('-', 2);
  const [bCore = '', bPre] = b.split('-', 2);
  const an = aCore.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const bn = bCore.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i += 1) {
    const d = (an[i] ?? 0) - (bn[i] ?? 0);
    if (d !== 0) return d;
  }
  if (aPre && !bPre) return -1;
  if (!aPre && bPre) return 1;
  return (aPre ?? '').localeCompare(bPre ?? '', undefined, { numeric: true });
}

export function isOutdated(installed: string | null, latest: string | null): boolean {
  return Boolean(installed && latest && compareVersions(installed, latest) < 0);
}

// ── Claude Code's own update switches ───────────────────────────────────────

function readJson(path: string): Record<string, unknown> | null {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

export interface ClaudeConfigPaths {
  /** `~/.claude.json` (or `$CLAUDE_CONFIG_DIR/.claude.json`). */
  stateFile: string;
  /** `~/.claude/settings.json`. */
  settingsFile: string;
}

export function claudeConfigPaths(env: NodeJS.ProcessEnv = process.env): ClaudeConfigPaths {
  const dir = env.CLAUDE_CONFIG_DIR?.trim();
  return {
    stateFile: dir ? join(dir, '.claude.json') : join(homedir(), '.claude.json'),
    settingsFile: join(dir || join(homedir(), '.claude'), 'settings.json'),
  };
}

function envFlagOn(value: unknown): boolean {
  if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') return false;
  const v = String(value).trim().toLowerCase();
  return v !== '' && v !== '0' && v !== 'false';
}

/** The person turned Claude Code's own updater off; Sideboard must not override that. */
export function claudeUpdaterOptOut(
  paths: ClaudeConfigPaths = claudeConfigPaths(),
  env: NodeJS.ProcessEnv = process.env,
): 'claude-setting' | 'env' | null {
  if (envFlagOn(env.DISABLE_AUTOUPDATER)) return 'env';
  const settings = readJson(paths.settingsFile);
  const settingsEnv = settings?.env;
  if (settingsEnv && typeof settingsEnv === 'object' && envFlagOn((settingsEnv as Record<string, unknown>).DISABLE_AUTOUPDATER)) {
    return 'env';
  }
  if (readJson(paths.stateFile)?.autoUpdates === false) return 'claude-setting';
  return null;
}

/** `latest` or `stable` (Claude Code's `autoUpdatesChannel`). */
export function claudeReleaseChannel(paths: ClaudeConfigPaths = claudeConfigPaths()): 'latest' | 'stable' {
  return readJson(paths.settingsFile)?.autoUpdatesChannel === 'stable' ? 'stable' : 'latest';
}

/** A native install lives under `~/.local/share/claude/versions/` (Conductor's copy is not ours to update). */
export function isNativeClaudeInstall(exe: string | null): boolean {
  if (!exe || isConductorBundledCli(exe)) return false;
  let real = exe;
  try {
    real = realpathSync(exe);
  } catch {
    return false;
  }
  return real.replace(/\\/g, '/').includes('/.local/share/claude/versions/');
}

/**
 * Whether this process may run `claude update` by itself. An isolated store
 * (`SIDEBOARD_APP_DATA`, which every `pnpm dev` app sets) cannot see the
 * installed app's switch or its Claude turns, yet shares the real CLI, so it
 * never arms the timer. `SIDEBOARD_DEV_CLI_AUTO_UPDATE=1` opts a Dev store in,
 * for testing against a fake `claude` (Settings → Claude Code executable path).
 */
export function cliAutoUpdateRunsHere(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.SIDEBOARD_APP_DATA?.trim()) return true;
  return env.SIDEBOARD_DEV_CLI_AUTO_UPDATE === '1';
}

export interface ClaudeUpdateInput {
  /** cliAutoUpdateRunsHere(). Omitted = true. */
  runsHere?: boolean;
  switchOn: boolean;
  optOut: 'claude-setting' | 'env' | null;
  native: boolean;
  installed: string | null;
  latest: string | null;
  last: ClaudeUpdateAttempt | null;
  now: number;
}

/** Null when Sideboard will run `claude update` by itself once no Claude turn is running. */
export function claudeAutoUpdateBlock(input: ClaudeUpdateInput): ClaudeAutoUpdateBlock | null {
  if (input.runsHere === false) return 'isolated-store';
  if (!input.switchOn) return 'switch-off';
  if (input.optOut) return input.optOut;
  if (!input.native) return 'not-native';
  const last = input.last;
  if (last && !last.ok && last.to === input.latest && input.now - last.at < FAILED_RETRY_MS) {
    return 'failed';
  }
  return null;
}

/** `update` now, `wait` for running Claude turns, or `none`. */
export function decideClaudeAutoUpdate(
  input: ClaudeUpdateInput & { claudeTurnsRunning: number },
): 'update' | 'wait' | 'none' {
  if (!isOutdated(input.installed, input.latest)) return 'none';
  if (claudeAutoUpdateBlock(input)) return 'none';
  return input.claudeTurnsRunning > 0 ? 'wait' : 'update';
}

// ── Cache ───────────────────────────────────────────────────────────────────

interface CacheFile {
  checkedAt: number | null;
  latest: Partial<Record<CliUpdateId, string | null>>;
  errors: Partial<Record<CliUpdateId, string>>;
  claudeLast: ClaudeUpdateAttempt | null;
}

let memory: CacheFile | null = null;

function cachePath(): string {
  return join(appDataDir(), 'cli-versions.json');
}

export function readCliVersionCache(): CacheFile {
  if (memory) return memory;
  const raw = existsSync(cachePath()) ? readJson(cachePath()) : null;
  memory = {
    checkedAt: typeof raw?.checkedAt === 'number' ? raw.checkedAt : null,
    latest: (raw?.latest as CacheFile['latest']) ?? {},
    errors: (raw?.errors as CacheFile['errors']) ?? {},
    claudeLast: (raw?.claudeLast as ClaudeUpdateAttempt | null) ?? null,
  };
  return memory;
}

function writeCache(next: CacheFile): void {
  memory = next;
  try {
    writeFileSync(cachePath(), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  } catch {
    // Store missing in a bare test env; memory still holds it.
  }
}

export function recordClaudeUpdateAttempt(attempt: ClaudeUpdateAttempt): void {
  writeCache({ ...readCliVersionCache(), claudeLast: attempt });
}

/** After an install or update, read `--version` again on the next lookup. */
export function invalidateInstalledCliVersions(): void {
  installedMemo.clear();
}

/** Tests only. */
export function resetCliVersionCacheForTests(): void {
  memory = null;
  installedMemo.clear();
  pathReady = null;
}

// ── Lookups ─────────────────────────────────────────────────────────────────

export type FetchDistTags = (pkg: string) => Promise<Record<string, string>>;

const fetchDistTagsDefault: FetchDistTags = async (pkg) => {
  const res = await fetch(`https://registry.npmjs.org/-/package/${pkg}/dist-tags`, {
    signal: AbortSignal.timeout(8_000),
  });
  if (!res.ok) throw new Error(`npm registry ${res.status}`);
  return (await res.json()) as Record<string, string>;
};

/** Look up every CLI's latest release and persist it. One request per npm package. */
export async function refreshLatestVersions(
  fetchDistTags: FetchDistTags = fetchDistTagsDefault,
  now = Date.now(),
): Promise<CacheFile> {
  const channel = claudeReleaseChannel();
  const latest: CacheFile['latest'] = {};
  const errors: CacheFile['errors'] = {};
  await Promise.all(
    SPECS.map(async (spec) => {
      if (!spec.npm) {
        latest[spec.id] = null;
        return;
      }
      try {
        const tags = await fetchDistTags(spec.npm);
        const tag = spec.id === 'claude' ? tags[channel] ?? tags.latest : tags.latest;
        latest[spec.id] = tag ?? null;
        if (!tag) errors[spec.id] = 'No release tag';
      } catch (err) {
        latest[spec.id] = null;
        errors[spec.id] = err instanceof Error ? err.message : String(err);
      }
    }),
  );
  const next = { ...readCliVersionCache(), checkedAt: now, latest, errors };
  writeCache(next);
  return next;
}

const INSTALLED_TTL_MS = 60_000;
const installedMemo = new Map<CliUpdateId, { at: number; exe: string | null; version: string | null }>();

let pathReady: Promise<void> | null = null;

/** Put `npm prefix -g`/bin on PATH once per process, without blocking the main thread. */
function enrichPathOnce(): Promise<void> {
  pathReady ??= (async () => {
    ensureAgentPath();
    const out = await run('npm', ['prefix', '-g'], { reject: false, timeoutMs: 8_000 });
    const prefix = out.exitCode === 0 ? out.stdout.trim().split(/\r?\n/).find(Boolean) : undefined;
    if (!prefix) return;
    const bin = process.platform === 'win32' ? prefix : join(prefix, 'bin');
    const parts = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
    if (!parts.includes(bin)) process.env.PATH = [bin, ...parts].join(delimiter);
  })();
  return pathReady;
}

/** The executable Sideboard would run: the Settings override, else the CLI on PATH. */
export async function resolveCliBin(id: CliUpdateId): Promise<string | null> {
  if (id === 'gemini' || id === 'copilot' || id === 'antigravity') return resolveAcpHarnessBin(id);
  const override = resolveAgentExecutable(id);
  if (isAbsolute(override) && existsSync(override)) return override;
  await enrichPathOnce();
  return whichOnPath(id);
}

/** Parsed `<exe> --version`, or null. */
export async function readCliVersion(exe: string): Promise<string | null> {
  const out = await run(exe, ['--version'], { reject: false, timeoutMs: 8_000 });
  return out.exitCode === 0 ? parseCliVersion(`${out.stdout}\n${out.stderr}`) : null;
}

/** `<bin> --version`, memoized for a minute. `fresh` skips the memo (after an update). */
export async function installedCliVersion(
  id: CliUpdateId,
  opts?: { fresh?: boolean; now?: number },
): Promise<{ exe: string | null; version: string | null }> {
  const now = opts?.now ?? Date.now();
  const hit = installedMemo.get(id);
  if (!opts?.fresh && hit && now - hit.at < INSTALLED_TTL_MS) return hit;
  const exe = await resolveCliBin(id);
  const version = exe ? await readCliVersion(exe) : null;
  const row = { at: now, exe, version };
  installedMemo.set(id, row);
  return row;
}

export interface CliVersionsDeps {
  fetchDistTags?: FetchDistTags;
  autoUpdateSwitch?: boolean;
  now?: number;
}

/**
 * Installed and latest for every CLI. Uses the cached lookup unless it is
 * older than LATEST_TTL_MS or `refresh` asks for a new one.
 */
export async function getCliVersions(
  opts: CliVersionsDeps & { refresh?: boolean; freshInstalled?: boolean } = {},
): Promise<CliVersionsSnapshot> {
  const now = opts.now ?? Date.now();
  let cache = readCliVersionCache();
  if (opts.refresh || cache.checkedAt == null || now - cache.checkedAt >= LATEST_TTL_MS) {
    cache = await refreshLatestVersions(opts.fetchDistTags, now);
  }
  const installed = await Promise.all(
    SPECS.map((s) => installedCliVersion(s.id, { fresh: opts.freshInstalled, now })),
  );
  const rows: CliVersionRow[] = SPECS.map((spec, i) => {
    const inst = installed[i]!;
    const latest = cache.latest[spec.id] ?? null;
    const err = cache.errors[spec.id];
    return {
      id: spec.id,
      label: spec.label,
      present: inst.exe != null,
      installed: inst.version,
      latest,
      outdated: isOutdated(inst.version, latest),
      ...(err ? { lookupError: err } : {}),
    };
  });
  const claudeRow = rows[0]!;
  const switchOn = opts.autoUpdateSwitch ?? claudeAutoUpdateEnabled();
  const block = claudeAutoUpdateBlock({
    runsHere: cliAutoUpdateRunsHere(),
    switchOn,
    optOut: claudeUpdaterOptOut(),
    native: isNativeClaudeInstall(installed[0]!.exe),
    installed: claudeRow.installed,
    latest: claudeRow.latest,
    last: cache.claudeLast,
    now,
  });
  return {
    rows,
    checkedAt: cache.checkedAt,
    claude: { autoUpdate: switchOn, block, last: cache.claudeLast },
    notice: noticeIds(rows, block),
  };
}

/** Outdated CLIs for the one-line notice. Claude stays out while it will update itself. */
export function noticeIds(rows: CliVersionRow[], claudeBlock: ClaudeAutoUpdateBlock | null): CliUpdateId[] {
  return rows
    .filter((r) => r.outdated && (r.id !== 'claude' || claudeBlock != null))
    .map((r) => r.id);
}
