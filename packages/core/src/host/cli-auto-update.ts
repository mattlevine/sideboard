/**
 * Keeps a native Claude Code install current while the Mac is idle. Runs only
 * in the process that owns `desktop-host.pid` (the desktop app, or
 * `sideboard serve` while the app is closed). A tick every CHECK_EVERY_MS reads
 * the cached latest version (looked up at most every LATEST_TTL_MS) and runs
 * `claude update` only when no Claude turn is running, so a turn is never cut.
 */
import { installAgent, type AgentSetupActionResult } from '../agents/install.js';
import {
  claudeUpdaterOptOut,
  decideClaudeAutoUpdate,
  getCliVersions,
  installedCliVersion,
  isNativeClaudeInstall,
  LATEST_TTL_MS,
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
  update?: () => Promise<AgentSetupActionResult>;
  fetchDistTags?: FetchDistTags;
  now?: () => number;
  /** A new lookup or an update changed what Settings and the notice show. */
  onChange?: (snapshot: CliVersionsSnapshot) => void;
}

/** Sideboard Claude turns in flight on this Mac (every chat, every workspace). */
export function countRunningClaudeTurns(): number {
  return listThreads().filter((t) => t.status === 'running' && t.agent === 'claude').length;
}

let inFlight = false;

/** One check. Exported for tests and for a manual nudge. */
export async function cliAutoUpdateTick(deps: CliAutoUpdateDeps = {}): Promise<CliAutoUpdateOutcome> {
  if (!(deps.isHost ?? isThisProcessDesktopHost)()) return 'not-host';
  if (inFlight) return 'busy';
  inFlight = true;
  try {
    const now = (deps.now ?? Date.now)();
    const switchOn = (deps.switchOn ?? claudeAutoUpdateEnabled)();
    let cache = readCliVersionCache();
    let looked = false;
    if (cache.checkedAt == null || now - cache.checkedAt >= LATEST_TTL_MS) {
      cache = await refreshLatestVersions(deps.fetchDistTags, now);
      looked = true;
    }
    const claude = await installedCliVersion('claude', { now });
    const latest = cache.latest.claude ?? null;
    const decision = decideClaudeAutoUpdate({
      switchOn,
      optOut: claudeUpdaterOptOut(),
      native: isNativeClaudeInstall(claude.exe),
      installed: claude.version,
      latest,
      last: cache.claudeLast,
      now,
      claudeTurnsRunning: (deps.claudeTurnsRunning ?? countRunningClaudeTurns)(),
    });
    const publish = async (freshInstalled: boolean) => {
      if (!deps.onChange) return;
      deps.onChange(
        await getCliVersions({ autoUpdateSwitch: switchOn, now, freshInstalled, fetchDistTags: deps.fetchDistTags }),
      );
    };
    if (decision !== 'update') {
      if (looked) await publish(false);
      return decision;
    }
    const result = await (deps.update ?? (() => installAgent('claude')))();
    const after = await installedCliVersion('claude', { fresh: true, now });
    recordClaudeUpdateAttempt({
      at: now,
      ok: result.ok,
      from: claude.version,
      to: latest,
      message: result.ok ? `Updated to ${after.version ?? latest}` : result.message,
    });
    await publish(true);
    return result.ok ? 'updated' : 'failed';
  } catch (err) {
    console.warn('CLI auto-update check skipped:', err instanceof Error ? err.message : err);
    return 'none';
  } finally {
    inFlight = false;
  }
}

let timer: ReturnType<typeof setInterval> | null = null;
let first: ReturnType<typeof setTimeout> | null = null;

/** Start the idle updater. Safe to call twice; the second call is a no-op. */
export function armCliAutoUpdate(deps: CliAutoUpdateDeps = {}): void {
  if (timer) return;
  const tick = () => void cliAutoUpdateTick(deps);
  first = setTimeout(tick, FIRST_CHECK_MS);
  first.unref?.();
  timer = setInterval(tick, CHECK_EVERY_MS);
  timer.unref?.();
}

export function stopCliAutoUpdate(): void {
  if (first) clearTimeout(first);
  if (timer) clearInterval(timer);
  first = null;
  timer = null;
}
