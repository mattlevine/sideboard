/**
 * Keeps a native Claude Code install current while the Mac is idle. Runs only
 * in the process that owns `desktop-host.pid` (the desktop app, or
 * `sideboard serve` while the app is closed). A tick every CHECK_EVERY_MS reads
 * the cached latest version (looked up at most every LATEST_TTL_MS) and runs
 * `claude update` only when no Claude turn is running, so a turn is never cut.
 */
import { runVendorUpdate, type AgentSetupActionResult } from '../agents/install.js';
import {
  claudeUpdaterOptOut,
  cliAutoUpdateRunsHere,
  compareVersions,
  decideClaudeAutoUpdate,
  getCliVersions,
  installedCliVersion,
  invalidateInstalledCliVersions,
  isNativeClaudeInstall,
  LATEST_TTL_MS,
  readCliVersion,
  readCliVersionCache,
  recordClaudeUpdateAttempt,
  refreshLatestVersions,
  type CliVersionsSnapshot,
  type FetchDistTags,
} from '../agents/cli-update.js';
import { claudeAutoUpdateEnabled } from '../store/app-settings.js';
import { isThisProcessDesktopHost } from '../store/desktop-host.js';
import { listThreads } from '../store/thread-store.js';

export const CHECK_EVERY_MS = 15 * 60_000;
const FIRST_CHECK_MS = 60_000;

export type CliAutoUpdateOutcome = 'not-host' | 'busy' | 'none' | 'wait' | 'updated' | 'failed';

export interface CliAutoUpdateDeps {
  isHost?: () => boolean;
  switchOn?: () => boolean;
  claudeTurnsRunning?: () => number;
  /** Runs `<exe> update` on the executable that passed the native check. */
  update?: (exe: string) => Promise<AgentSetupActionResult>;
  fetchDistTags?: FetchDistTags;
  now?: () => number;
  /** A new lookup or an update changed what Settings and the notice show. */
  onChange?: (snapshot: CliVersionsSnapshot) => void;
}

/** Sideboard Claude turns in flight on this Mac (every chat, every workspace). */
export function countRunningClaudeTurns(): number {
  return listThreads().filter((t) => t.status === 'running' && t.agent === 'claude').length;
}

/** Owns desktop-host.pid and is not an isolated Dev store (see cliAutoUpdateRunsHere). */
function defaultIsHost(): boolean {
  return cliAutoUpdateRunsHere() && isThisProcessDesktopHost();
}

let inFlight = false;

/** One check. Exported for tests and for a manual nudge. */
export async function cliAutoUpdateTick(deps: CliAutoUpdateDeps = {}): Promise<CliAutoUpdateOutcome> {
  const isHost = deps.isHost ?? defaultIsHost;
  const switchOn = deps.switchOn ?? claudeAutoUpdateEnabled;
  const turnsRunning = deps.claudeTurnsRunning ?? countRunningClaudeTurns;
  if (!isHost()) return 'not-host';
  if (inFlight) return 'busy';
  inFlight = true;
  try {
    const now = (deps.now ?? Date.now)();
    let cache = readCliVersionCache();
    let looked = false;
    if (cache.checkedAt == null || now - cache.checkedAt >= LATEST_TTL_MS) {
      cache = await refreshLatestVersions(deps.fetchDistTags, now);
      looked = true;
    }
    const claude = await installedCliVersion('claude', { now });
    const latest = cache.latest.claude ?? null;
    const publish = async () => {
      if (!deps.onChange) return;
      deps.onChange(
        await getCliVersions({ autoUpdateSwitch: switchOn(), now, fetchDistTags: deps.fetchDistTags }),
      );
    };
    // The gate. Every input is read here, after the last await (the switch, host
    // ownership, Claude's own opt-out, running turns can change during a lookup),
    // and nothing awaits between it and the update.
    if (!isHost()) return 'not-host';
    const decision = decideClaudeAutoUpdate({
      switchOn: switchOn(),
      optOut: claudeUpdaterOptOut(),
      native: isNativeClaudeInstall(claude.exe),
      installed: claude.version,
      latest,
      last: cache.claudeLast,
      now,
      claudeTurnsRunning: turnsRunning(),
    });
    if (decision !== 'update' || !claude.exe) {
      if (looked) await publish();
      return decision === 'update' ? 'none' : decision;
    }
    const exe = claude.exe;
    const result = await (deps.update ?? ((path) => runVendorUpdate(path, ['update'])))(exe);
    const after = await readCliVersion(exe);
    invalidateInstalledCliVersions();
    const moved = Boolean(after && claude.version && compareVersions(after, claude.version) > 0);
    const ok = result.ok && moved;
    recordClaudeUpdateAttempt({
      at: now,
      ok,
      from: claude.version,
      to: latest,
      message: ok
        ? `Updated to ${after}`
        : result.ok
          ? `claude update exited 0, but ${exe} is still ${after ?? 'unreadable'}`
          : result.message,
    });
    await publish();
    return ok ? 'updated' : 'failed';
  } catch (err) {
    console.warn('CLI auto-update check skipped:', err instanceof Error ? err.message : err);
    return 'none';
  } finally {
    inFlight = false;
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
let first: ReturnType<typeof setTimeout> | null = null;

/**
 * Start the idle updater. Safe to call twice; the second call is a no-op.
 * Returns false (and arms nothing) in an isolated Dev store.
 */
export function armCliAutoUpdate(deps: CliAutoUpdateDeps = {}): boolean {
  if (timer) return true;
  if (!cliAutoUpdateRunsHere()) return false;
  const tick = () => void cliAutoUpdateTick(deps);
  first = setTimeout(tick, FIRST_CHECK_MS);
  first.unref?.();
  timer = setInterval(tick, CHECK_EVERY_MS);
  timer.unref?.();
  return true;
}

export function stopCliAutoUpdate(): void {
  if (first) clearTimeout(first);
  if (timer) clearInterval(timer);
  first = null;
  timer = null;
}
