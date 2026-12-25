import { existsSync, watch as fsWatch, type FSWatcher } from 'node:fs';
import { basename, join } from 'node:path';

/**
 * When to take a snapshot (docs/system/self-hosted-cloud.md §25.1, "When"):
 * 2 seconds after the last change, and at least every 10 seconds while changes
 * continue, from a recursive watcher over the checkout **and its git directory**
 * (in a linked worktree that is outside the checkout), plus a slow sweep in
 * case the watcher missed something.
 */

export interface DebounceOptions {
  quietMs?: number;
  maxWaitMs?: number;
}

export interface Timers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (h: unknown) => void;
  now: () => number;
}

const realTimers: Timers = {
  setTimeout: (fn, ms) => {
    const h = setTimeout(fn, ms);
    h.unref?.();
    return h;
  },
  clearTimeout: (h) => clearTimeout(h as NodeJS.Timeout),
  now: () => Date.now(),
};

export const DEFAULT_QUIET_MS = 2_000;
export const DEFAULT_MAX_WAIT_MS = 10_000;
export const DEFAULT_SWEEP_MS = 60_000;

export interface Debouncer {
  poke: () => void;
  cancel: () => void;
  pending: () => boolean;
}

export function createDebouncer(fire: () => void, opts: DebounceOptions = {}, timers: Timers = realTimers): Debouncer {
  const quietMs = opts.quietMs ?? DEFAULT_QUIET_MS;
  const maxWaitMs = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  let quiet: unknown = null;
  let firstAt: number | null = null;
  const go = () => {
    if (quiet != null) timers.clearTimeout(quiet);
    quiet = null;
    firstAt = null;
    fire();
  };
  return {
    poke() {
      const now = timers.now();
      if (firstAt == null) firstAt = now;
      if (quiet != null) timers.clearTimeout(quiet);
      const untilMax = Math.max(0, firstAt + maxWaitMs - now);
      quiet = timers.setTimeout(go, Math.min(quietMs, untilMax));
    },
    cancel() {
      if (quiet != null) timers.clearTimeout(quiet);
      quiet = null;
      firstAt = null;
    },
    pending: () => firstAt != null,
  };
}

const IGNORED_SEGMENTS = new Set(['node_modules', '.git']);

/** A change in the checkout that cannot be part of a snapshot, or only noise. */
export function ignoredInCheckout(rel: string): boolean {
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  if (parts.some((p) => IGNORED_SEGMENTS.has(p))) return true;
  if (parts[0] === '.context' && ['cli', 'mirror', '.sideboard'].includes(parts[1] ?? '')) return true;
  return false;
}

/** Only git's own state counts in the git directory: not its objects, logs or locks. */
export function relevantInGitDir(rel: string): boolean {
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  const first = parts[0] ?? '';
  const last = parts[parts.length - 1] ?? '';
  if (last.endsWith('.lock')) return false;
  if (['objects', 'logs', 'hooks', 'info', 'lfs'].includes(first)) return false;
  return (
    ['HEAD', 'index', 'packed-refs', 'refs', 'rebase-merge', 'rebase-apply', 'sequencer', 'REBASE_HEAD', 'ORIG_HEAD'].includes(first) ||
    /^(MERGE_|CHERRY_PICK_|REVERT_|SQUASH_)/.test(first)
  );
}

export interface WatchOptions extends DebounceOptions {
  checkout: string;
  gitDir: string;
  onChange: () => void;
  onError?: (err: Error) => void;
  sweepMs?: number;
  /** For tests. */
  watch?: typeof fsWatch;
  timers?: Timers;
}

export interface Watching {
  close: () => void;
}

export function watchWorkspace(o: WatchOptions): Watching {
  const watch = o.watch ?? fsWatch;
  const timers = o.timers ?? realTimers;
  const debounce = createDebouncer(o.onChange, o, timers);
  const watchers: FSWatcher[] = [];
  const open = (dir: string, keep: (rel: string) => boolean) => {
    try {
      const w = watch(dir, { recursive: true }, (_event, name) => {
        // macOS starts with a "change" naming the watched folder itself, which nothing changed.
        if (name != null && String(name) === basename(dir) && !existsSync(join(dir, String(name)))) return;
        if (name == null || keep(String(name))) debounce.poke();
      });
      w.on('error', (err) => o.onError?.(err));
      watchers.push(w);
    } catch (err) {
      o.onError?.(err instanceof Error ? err : new Error(String(err)));
    }
  };
  open(o.checkout, (rel) => !ignoredInCheckout(rel));
  // Its own watcher: in a linked worktree the git directory is outside the checkout, and inside it the
  // checkout's watcher drops `.git/`.
  open(o.gitDir, relevantInGitDir);
  const sweepMs = o.sweepMs ?? DEFAULT_SWEEP_MS;
  const sweep = sweepMs > 0 ? setInterval(() => debounce.poke(), sweepMs) : null;
  sweep?.unref();
  return {
    close() {
      debounce.cancel();
      if (sweep) clearInterval(sweep);
      for (const w of watchers.splice(0)) w.close();
    },
  };
}
