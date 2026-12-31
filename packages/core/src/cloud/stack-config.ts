import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parse as parseToml } from 'smol-toml';
import { macCloudDir } from './mac-state.js';
import { DEFAULT_MAX_RUNNING, MAX_RUNNING_CEILING } from './pool-limits.js';

/**
 * `~/.sideboard/cloud/stack.toml` (docs/system/self-hosted-cloud.md §9.2).
 * Secrets are never in this file. Preview rules are enforced here so neither
 * the CLI nor Settings can write a stack the preview does not allow:
 * `egress = "none"` and `idle_mode = "suspend"` are refused until S4.
 *
 * `[workspaces] egress` is `"open"` (the public web, also when the key is
 * absent). There is no allowlist: `"allowlist"` and `egress_allow`, which
 * earlier releases wrote, are ignored with a notice.
 *
 * `[workspaces] provider` (§21.15): `"sprites"` is the default for a new stack;
 * a file without the key keeps `"machines"`, what it was deployed with, so an
 * upgrade never switches a running stack's provider. Machines stay until S5.
 */

export type StackConfig = {
  schema: 1;
  name: string;
  release: string;
  provider: 'fly';
  fly: { org: string; region: string; tokenExpiry: string };
  host: { size: 'xs' | 's' };
  workspaces: {
    provider: 'sprites' | 'machines';
    size: 'medium' | 'large';
    volumeGb: number;
    idleStop: string;
    idleMode: 'stop';
    archiveAfter: string;
  };
  /** Sprites (§21.3, §21.9): the Sprites org slug, the fork token's create budget, each workspace's spend limit. */
  sprites: { org: string; maxSprites: number; spendLimitCents: number };
  limits: {
    maxRunning: number;
    maxMachines: number;
    sizes: string[];
    maxMachineHours: number;
    maxCreatesPerHour: number;
    /** The monthly dollar budget on Sprites, in cents (pool-cost.ts). */
    maxMonthlyCents: number;
    /** Cloud automations' own monthly budget, in cents, beside the workspaces' (host/pool-automation.ts). */
    maxAutomationMonthlyCents: number;
  };
  /** Settings in the file that no longer do anything, for `plan` and `deploy` to say. */
  notices: string[];
};

/** $40 a month (docs/system/cloud-automations-sandbox.md). */
const DEFAULT_AUTOMATION_CENTS = 4000;

export const STACK_NAME_RE = /^[a-z][a-z0-9-]{1,20}[a-z0-9]$/;

/** Fly guest sizes the stack names map to. */
export const HOST_SIZES = { xs: { cpuKind: 'shared', cpus: 1, memoryMb: 256 }, s: { cpuKind: 'shared', cpus: 1, memoryMb: 512 } } as const;

export function stackConfigPath(dir = macCloudDir()): string {
  return join(dir, 'stack.toml');
}

export function defaultStackConfig(input: { name: string; release: string; org: string; region?: string; provider?: 'sprites' | 'machines'; spritesOrg?: string }): StackConfig {
  return {
    schema: 1,
    name: input.name,
    release: input.release,
    provider: 'fly',
    fly: { org: input.org, region: input.region ?? 'sjc', tokenExpiry: '2160h' },
    host: { size: 'xs' },
    workspaces: { provider: input.provider ?? 'sprites', size: 'large', volumeGb: 10, idleStop: '15m', idleMode: 'stop', archiveAfter: '14d' },
    sprites: { org: input.spritesOrg ?? '', maxSprites: 50, spendLimitCents: 2000 },
    limits: { maxRunning: DEFAULT_MAX_RUNNING, maxMachines: 10, sizes: ['medium', 'large'], maxMachineHours: 300, maxCreatesPerHour: 6, maxMonthlyCents: 3000, maxAutomationMonthlyCents: DEFAULT_AUTOMATION_CENTS },
    notices: [],
  };
}

function checkedIdleStop(text: string): string {
  try {
    idleStopMs(text);
  } catch (err) {
    fail(`[workspaces] ${err instanceof Error ? err.message : String(err)}`);
  }
  return text;
}

function fail(message: string): never {
  throw new Error(`stack.toml: ${message}`);
}

function section(raw: Record<string, unknown>, key: string): Record<string, unknown> {
  const value = raw[key];
  if (value === undefined) return {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`[${key}] must be a table`);
  return value as Record<string, unknown>;
}

function str(t: Record<string, unknown>, key: string, fallback: string): string {
  const v = t[key];
  if (v === undefined) return fallback;
  if (typeof v !== 'string' || !v.trim()) fail(`${key} must be a string`);
  return v.trim();
}

function num(t: Record<string, unknown>, key: string, fallback: number, min: number, max: number): number {
  const v = t[key];
  if (v === undefined) return fallback;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) fail(`${key} must be an integer from ${min} to ${max}`);
  return v;
}

/** Over the provider's ceiling a host would run the default instead, so it is refused here. Teardown takes it, as it does `idle_stop`. */
function maxRunning(limits: Record<string, unknown>, provider: 'sprites' | 'machines', opts: StackConfigReadOptions): number {
  return num(limits, 'max_running', DEFAULT_MAX_RUNNING, 1, MAX_RUNNING_CEILING[opts.teardown ? 'machines' : provider]);
}

/**
 * `idle_stop` (`90s`, `15m`, `2h`) in ms, within what both hosts accept: 1 minute to 24 hours. Outside it, a host
 * would quietly fall back to its default (6 or 15 minutes), so the value is refused here instead (second review, 7).
 */
export const IDLE_STOP_RANGE_MS = { min: 60_000, max: 24 * 3_600_000 } as const;
export function idleStopMs(text: string): number {
  const m = /^(\d+)(s|m|h)$/.exec(text.trim());
  if (!m) throw new Error(`idle_stop must look like 15m (got ${JSON.stringify(text)})`);
  const ms = Number(m[1]) * { s: 1000, m: 60_000, h: 3_600_000 }[m[2] as 's' | 'm' | 'h'];
  if (ms < IDLE_STOP_RANGE_MS.min || ms > IDLE_STOP_RANGE_MS.max) throw new Error(`idle_stop must be between 1m and 24h (got ${JSON.stringify(text)})`);
  return ms;
}

/**
 * `teardown`: for Lock, the forgotten-device cleanup and `destroy` (third review, 3). They must work with any
 * stack.toml that names the stack, so settings only `deploy` uses (`idle_stop`) are read as written, unchecked.
 */
export type StackConfigReadOptions = { teardown?: boolean };

export function parseStackConfig(text: string, opts: StackConfigReadOptions = {}): StackConfig {
  let raw: Record<string, unknown>;
  try {
    raw = parseToml(text) as Record<string, unknown>;
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
  }
  if (raw.schema !== undefined && raw.schema !== 1) fail('this CLI reads schema 1');
  const name = str(raw, 'name', '');
  if (!STACK_NAME_RE.test(name)) fail('name must be 3–22 lowercase letters, digits or dashes, starting with a letter');
  // Sprites prefixes and labels append these; a name with one could fall under another stack's (sprites/naming.ts).
  for (const seg of ['-ws', '-p-', '-all']) if (name.includes(seg)) fail(`name must not contain "${seg}"`);
  const release = str(raw, 'release', '');
  if (!/^\d+\.\d+\.\d+$/.test(release)) fail('release must be a Sideboard version like 0.1.392');
  if (str(raw, 'provider', 'fly') !== 'fly') fail('provider must be "fly" (the only provider so far)');
  const fly = section(raw, 'fly');
  const host = section(raw, 'host');
  const ws = section(raw, 'workspaces');
  const limits = section(raw, 'limits');
  const sprites = section(raw, 'sprites');
  const provider = str(ws, 'provider', 'machines');
  if (provider !== 'sprites' && provider !== 'machines') fail('[workspaces] provider must be "sprites" or "machines"');
  // Empty until known: `deploy --workspaces` on Sprites asks for it (the Sprites org slug is not the Fly org's).
  const spritesOrg = typeof sprites.org === 'string' ? sprites.org.trim() : '';
  if (spritesOrg && !/^[a-z0-9][a-z0-9-]{0,62}$/.test(spritesOrg)) fail('[sprites] org must be a Sprites org slug');
  const base = defaultStackConfig({ name, release, org: str(fly, 'org', ''), region: str(fly, 'region', 'sjc') });
  if (!base.fly.org) fail('[fly] org is required');
  const hostSize = str(host, 'size', 'xs');
  if (hostSize !== 'xs' && hostSize !== 's') fail('[host] size must be "xs" or "s"');
  const wsSize = str(ws, 'size', 'large');
  if (wsSize !== 'medium' && wsSize !== 'large') fail('[workspaces] size must be "medium" or "large"');
  const idleMode = str(ws, 'idle_mode', 'stop');
  if (idleMode !== 'stop') fail('[workspaces] idle_mode "suspend" is not available in the preview (it needs S4 and an untainted volume)');
  const egress = str(ws, 'egress', 'open');
  if (egress !== 'open' && egress !== 'allowlist') fail(`[workspaces] egress "${egress}" is not available in the preview; only "open"`);
  const notices: string[] = [];
  const ignored = (what: string) => notices.push(`stack.toml: [workspaces] ${what} is ignored. There is no allowlist: cloud workspaces reach the public web.`);
  if (egress === 'allowlist') ignored('egress = "allowlist"');
  // Every file an earlier release wrote has `egress_allow = []`, which asked for nothing.
  if (ws.egress_allow !== undefined && !(Array.isArray(ws.egress_allow) && ws.egress_allow.length === 0)) ignored('egress_allow');
  const sizes = limits.sizes ?? base.limits.sizes;
  if (!Array.isArray(sizes) || !sizes.every((s) => s === 'medium' || s === 'large')) fail('[limits] sizes may list only "medium" and "large"');
  return {
    ...base,
    fly: { ...base.fly, tokenExpiry: str(fly, 'token_expiry', '2160h') },
    host: { size: hostSize },
    workspaces: {
      provider,
      size: wsSize,
      volumeGb: num(ws, 'volume_gb', 10, 1, 500),
      idleStop: opts.teardown ? str(ws, 'idle_stop', '15m') : checkedIdleStop(str(ws, 'idle_stop', '15m')),
      idleMode: 'stop',
      archiveAfter: str(ws, 'archive_after', '14d'),
    },
    notices,
    sprites: { org: spritesOrg, maxSprites: num(sprites, 'max_sprites', 50, 1, 10_000), spendLimitCents: num(sprites, 'spend_limit_cents', 2000, 100, 10_000_000) },
    limits: {
      maxRunning: maxRunning(limits, provider, opts),
      maxMachines: num(limits, 'max_machines', 10, 1, 50),
      sizes: sizes as string[],
      maxMachineHours: num(limits, 'max_machine_hours', 300, 1, 5000),
      maxCreatesPerHour: num(limits, 'max_creates_per_hour', 6, 1, 60),
      maxMonthlyCents: num(limits, 'max_monthly_cents', 3000, 100, 10_000_000),
      maxAutomationMonthlyCents: num(limits, 'max_automation_monthly_cents', DEFAULT_AUTOMATION_CENTS, 100, 10_000_000),
    },
  };
}

export function formatStackConfig(c: StackConfig): string {
  const list = (items: string[]) => `[${items.map((i) => JSON.stringify(i)).join(', ')}]`;
  return `# ~/.sideboard/cloud/stack.toml (docs/system/self-hosted-cloud.md §9.2). No secrets here.
schema   = 1
name     = ${JSON.stringify(c.name)}
release  = ${JSON.stringify(c.release)}
provider = "fly"
# The relay is not configured here: the stack uses this Mac's relay (Settings → Remote).

[fly]
org    = ${JSON.stringify(c.fly.org)}
region = ${JSON.stringify(c.fly.region)}
token_expiry = ${JSON.stringify(c.fly.tokenExpiry)}

[host]
size = ${JSON.stringify(c.host.size)}

[workspaces]
provider      = ${JSON.stringify(c.workspaces.provider)}  # "sprites" (§21) or "machines" (until S5)
size          = ${JSON.stringify(c.workspaces.size)}
volume_gb     = ${c.workspaces.volumeGb}
idle_stop     = ${JSON.stringify(c.workspaces.idleStop)}
idle_mode     = "stop"
archive_after = ${JSON.stringify(c.workspaces.archiveAfter)}
egress        = "open"  # public web; private and metadata addresses blocked (§2.5)

[sprites]
org               = ${JSON.stringify(c.sprites.org)}
max_sprites       = ${c.sprites.maxSprites}
spend_limit_cents = ${c.sprites.spendLimitCents}

[limits]
max_running          = ${c.limits.maxRunning}
max_machines         = ${c.limits.maxMachines}
sizes                = ${list(c.limits.sizes)}
max_machine_hours    = ${c.limits.maxMachineHours}
max_creates_per_hour = ${c.limits.maxCreatesPerHour}
max_monthly_cents    = ${c.limits.maxMonthlyCents}
${c.limits.maxAutomationMonthlyCents === DEFAULT_AUTOMATION_CENTS ? '' : `max_automation_monthly_cents = ${c.limits.maxAutomationMonthlyCents}\n`}`;
}

export function readStackConfig(dir = macCloudDir(), opts: StackConfigReadOptions = {}): StackConfig | null {
  const path = stackConfigPath(dir);
  return existsSync(path) ? parseStackConfig(readFileSync(path, 'utf8'), opts) : null;
}

export function writeStackConfig(config: StackConfig, dir = macCloudDir()): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(stackConfigPath(dir), formatStackConfig(config), { mode: 0o600 });
}

/** `upgrade` records the release the host now runs: that one line changes, and the person's file stays theirs. */
export function setStackRelease(release: string, dir = macCloudDir()): void {
  const path = stackConfigPath(dir);
  const text = readFileSync(path, 'utf8');
  const table = text.search(/^\s*\[/m);
  const top = table < 0 ? text : text.slice(0, table);
  const next = top.replace(/^(\s*release\s*=\s*)(["'])[^"'\n]*\2/m, `$1${JSON.stringify(release)}`) + text.slice(top.length);
  if (parseStackConfig(next, { teardown: true }).release !== release) throw new Error(`Could not set release = "${release}" in ${path}; set it there by hand.`);
  if (next !== text) writeFileSync(path, next, { mode: 0o600 });
}
