import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import { stripNestedElectronEnv } from '../hook/nested-electron-env.js';
import type { RepoListenerSettingsRow } from '../ipc/listeners-api.js';
import {
  discoverRepoListeners,
  listenerKey,
  type DiscoveredListener,
} from '../listeners/discover.js';
import {
  emptyListenerBatchBuffer,
  formatListenerBatchWindow,
  listenerBatchCount,
  MIN_LISTENER_BATCH_MS,
  pushListenerBatchLines,
  type ListenerBatchBuffer,
} from '../listeners/batch.js';
import { isRepoListenerEnabled, loadListenerEnableMap } from '../listeners/enable.js';
import { isListenerExpired } from '../listeners/expire.js';
import { applyListenerFilter } from '../listeners/filter.js';
import {
  formatListenerBatchWakePrompt,
  formatListenerWakePrompt,
} from '../listeners/format-wake.js';
import { routeListenerWake } from '../listeners/route.js';
import {
  getListenerSpendForGate,
  getListenerSpentUsd,
  isListenerSpendExhausted,
  noteListenerWake,
  settleListenerSpent,
} from '../listeners/spend.js';
import { isThisProcessDesktopHost } from '../store/desktop-host.js';
import { resolveOrchestratorDefaults } from '../store/app-settings.js';
import { listWorkspaces } from '../store/workspaces.js';

export interface ListenerWatchDeps {
  listListeners(): DiscoveredListener[];
  isEnabled(repoPath: string, id: string): boolean;
  spawn(scriptPath: string, cwd: string): ChildProcess;
  route(repoPath: string): { targetId: string | null };
  send(threadId: string, prompt: string): Promise<void>;
  /** Return the new orchestration thread id when known (for spend attribution). */
  startOrchestration(prompt: string): Promise<string | void | null | undefined>;
  /** Return true to wake; false to drop. Default: run sibling filter or keep-all. */
  filterKeeps?(listener: DiscoveredListener, eventLine: string): Promise<boolean>;
  /** USD for the spend gate (settled, or cap while a capped wake is pending). Default: host ledger. */
  recordedSpentUsd?(listener: DiscoveredListener): number;
  /** Remember a delivered wake so its turn costUsd can be attributed. */
  noteWake?(listener: DiscoveredListener, threadId: string | null, wakeText: string): void;
}

type Running = {
  key: string;
  child: ChildProcess;
  listener: DiscoveredListener;
  /** Serialize stdout wakes so a burst cannot open many parallel orchestrations. */
  deliverChain: Promise<void>;
};

/**
 * Kept lines for a batched listener, keyed like `running`. Lives outside the
 * child row so a script that exits and is restarted keeps its window.
 */
type BatchState = {
  listener: DiscoveredListener;
  deps: ListenerWatchDeps;
  buffer: ListenerBatchBuffer;
  /** Window the buffered lines were collected under (label survives a removed file). */
  windowMs: number;
  timer: ReturnType<typeof setTimeout> | null;
  /** Serialize flushes so a slow wake and the next timer cannot overlap. */
  chain: Promise<void>;
  /** Expire reached: one last (spend-gated) flush is queued, then the state is cleared. */
  finalizing: boolean;
};

const running = new Map<string, Running>();
const batches = new Map<string, BatchState>();
let armTimer: ReturnType<typeof setInterval> | null = null;

const RECONCILE_MS = 5_000;

export function stopListenerWatch(): void {
  if (armTimer) clearInterval(armTimer);
  armTimer = null;
  for (const row of [...running.values()]) stopOne(row);
  running.clear();
  for (const key of [...batches.keys()]) clearBatch(key);
}

/** Test hook. */
export function resetListenerWatchForTests(): void {
  stopListenerWatch();
}

/**
 * Arm the host listener runners. No-ops unless this process owns the desktop
 * host. Safe to call often: reconciles enabled scripts and stops the rest.
 */
export function armListenerWatch(): void {
  if (!isThisProcessDesktopHost()) {
    stopListenerWatch();
    return;
  }
  reconcileListenerWatch();
  if (armTimer) return;
  armTimer = setInterval(() => {
    if (!isThisProcessDesktopHost()) {
      stopListenerWatch();
      return;
    }
    reconcileListenerWatch();
  }, RECONCILE_MS);
  armTimer.unref?.();
}

export function reconcileListenerWatch(deps: ListenerWatchDeps = realDeps()): void {
  const wanted = new Map<string, DiscoveredListener>();
  /** Enabled but past expire: the partial batch window still flushes once. */
  const expired = new Map<string, DiscoveredListener>();
  const nowMs = Date.now();
  for (const listener of deps.listListeners()) {
    if (!deps.isEnabled(listener.repoPath, listener.id)) continue;
    const key = listenerKey(listener.repoPath, listener.id);
    if (isListenerExpired(listener, nowMs)) {
      expired.set(key, listener);
      continue;
    }
    wanted.set(key, listener);
  }
  for (const [key, row] of [...running.entries()]) {
    if (wanted.has(key)) continue;
    stopOne(row);
    running.delete(key);
  }
  // Expired: flush the partial window once. Disabled or removed: discard, no wake.
  for (const [key, state] of [...batches.entries()]) {
    const next = wanted.get(key);
    const ended = expired.get(key);
    if (next) {
      state.listener = next;
    } else if (ended) {
      state.listener = ended;
      queueBatchFlush(key, state);
    } else {
      clearBatch(key);
    }
  }
  for (const [key, listener] of wanted) {
    const existing = running.get(key);
    if (existing && !existing.child.killed && existing.child.exitCode == null) {
      // Agents may rewrite expire (or other discovery fields) while the script runs.
      existing.listener = listener;
      continue;
    }
    if (existing) {
      stopOne(existing);
      running.delete(key);
    }
    startOne(listener, deps);
  }
}

/** Enable, then expire, then filter — the per-line gates before any wake or buffer. */
async function listenerLineKept(
  listener: DiscoveredListener,
  eventLine: string,
  deps: ListenerWatchDeps,
): Promise<boolean> {
  if (!deps.isEnabled(listener.repoPath, listener.id)) return false;
  if (isListenerExpired(listener)) return false;
  return deps.filterKeeps
    ? await deps.filterKeeps(listener, eventLine)
    : await applyListenerFilter(listener, eventLine);
}

function hasBatchWindow(listener: DiscoveredListener): boolean {
  const ms = listener.batchWindowMs;
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0;
}

/** One stdout line: buffer it for a batched listener, else wake now. */
export async function acceptListenerLine(
  listener: DiscoveredListener,
  eventLine: string,
  deps: ListenerWatchDeps,
): Promise<void> {
  if (hasBatchWindow(listener)) return bufferListenerEvent(listener, eventLine, deps);
  return deliverListenerEvent(listener, eventLine, deps);
}

/** Deliver one stdout line as a prefixed information-only wake. */
export async function deliverListenerEvent(
  listener: DiscoveredListener,
  eventLine: string,
  deps: ListenerWatchDeps,
): Promise<void> {
  if (!(await listenerLineKept(listener, eventLine, deps))) return;
  const spent = deps.recordedSpentUsd?.(listener) ?? 0;
  if (isListenerSpendExhausted(listener, spent)) return;
  const prompt = formatListenerWakePrompt({
    id: listener.id,
    workspaceName: listener.workspaceName,
    eventLine,
  });
  const threadId = await sendListenerWake(listener, prompt, deps);
  noteListenerWakeSafely(listener, threadId, prompt, deps);
}

/**
 * Keep a line for the listener's batch window (after enable / expire / filter).
 * The first buffered line opens the window; its end flushes one wake.
 */
export async function bufferListenerEvent(
  listener: DiscoveredListener,
  eventLine: string,
  deps: ListenerWatchDeps,
): Promise<void> {
  if (!(await listenerLineKept(listener, eventLine, deps))) return;
  const key = listenerKey(listener.repoPath, listener.id);
  let state = batches.get(key);
  if (!state) {
    state = {
      listener,
      deps,
      buffer: emptyListenerBatchBuffer(),
      windowMs: listener.batchWindowMs ?? MIN_LISTENER_BATCH_MS,
      timer: null,
      chain: Promise.resolve(),
      finalizing: false,
    };
    batches.set(key, state);
  }
  state.listener = listener;
  state.deps = deps;
  if (hasBatchWindow(listener)) state.windowMs = listener.batchWindowMs!;
  pushListenerBatchLines(state.buffer, [eventLine]);
  armBatchTimer(key, state);
}

/**
 * Window end: deliver one wake carrying the buffered lines. Disabled → discard.
 * Spend refusal or a failed send → keep for the next window. At expire the
 * partial window flushes once (still spend-gated), then the buffer is cleared.
 */
export async function flushListenerBatch(repoPath: string, id: string): Promise<void> {
  const key = listenerKey(repoPath, id);
  const state = batches.get(key);
  if (!state) return;
  const { listener, deps } = state;
  if (!deps.isEnabled(listener.repoPath, listener.id)) {
    clearBatch(key);
    return;
  }
  // Past expire there is no next window: this is the last flush either way.
  const final = isListenerExpired(listener);
  const settle = () => {
    if (batches.get(key) !== state) return;
    if (final) clearBatch(key);
    else armBatchTimer(key, state);
  };
  if (listenerBatchCount(state.buffer) === 0) {
    settle();
    return;
  }
  const spent = deps.recordedSpentUsd?.(listener) ?? 0;
  if (isListenerSpendExhausted(listener, spent)) {
    settle();
    return;
  }
  const taken = state.buffer;
  state.buffer = emptyListenerBatchBuffer();
  const prompt = formatListenerBatchWakePrompt({
    id: listener.id,
    workspaceName: listener.workspaceName,
    window: formatListenerBatchWindow(state.windowMs),
    lines: taken.lines,
    omitted: taken.omitted,
  });
  let threadId: string | null;
  try {
    threadId = await sendListenerWake(listener, prompt, deps);
  } catch {
    // Only a failed send re-queues: older lines first, then lines that arrived meanwhile.
    if (batches.get(key) === state && !final) {
      pushListenerBatchLines(taken, state.buffer.lines, state.buffer.omitted);
      state.buffer = taken;
    }
    settle();
    return;
  }
  // The wake landed. A bookkeeping failure must not deliver the same lines twice.
  noteListenerWakeSafely(listener, threadId, prompt, deps);
  settle();
}

/** Buffered line count for Settings (0 when none or not batched). */
export function listenerBatchBufferedCount(repoPath: string, id: string): number {
  return listenerBatchCount(batches.get(listenerKey(repoPath, id))?.buffer);
}

function armBatchTimer(key: string, state: BatchState): void {
  if (state.timer || state.finalizing || listenerBatchCount(state.buffer) === 0) return;
  // Close the window early at expire so the partial batch flushes on time.
  let delay = state.windowMs;
  const expireMs = state.listener.expiresAt ? Date.parse(state.listener.expiresAt) : NaN;
  if (Number.isFinite(expireMs)) delay = Math.min(delay, Math.max(0, expireMs - Date.now()));
  state.timer = setTimeout(() => {
    state.timer = null;
    if (batches.get(key) !== state) return;
    if (isListenerExpired(state.listener)) {
      queueBatchFlush(key, state);
      return;
    }
    state.chain = state.chain
      .then(() => flushListenerBatch(state.listener.repoPath, state.listener.id))
      .catch(() => {
        // Next window retries.
      });
  }, delay);
  state.timer.unref?.();
}

/** Queue the one final flush at expire (timer or reconcile, whichever sees it first). */
function queueBatchFlush(key: string, state: BatchState): void {
  if (state.finalizing) return;
  state.finalizing = true;
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  state.chain = state.chain
    .then(() => flushListenerBatch(state.listener.repoPath, state.listener.id))
    .catch(() => {
      // No next window past expire.
    })
    .finally(() => {
      if (batches.get(key) === state) clearBatch(key);
    });
}

function clearBatch(key: string): void {
  const state = batches.get(key);
  if (!state) return;
  if (state.timer) clearTimeout(state.timer);
  state.timer = null;
  batches.delete(key);
}

/** Route and send one wake. Throws only when the send itself fails. Returns the thread id when known. */
async function sendListenerWake(
  listener: DiscoveredListener,
  prompt: string,
  deps: ListenerWatchDeps,
): Promise<string | null> {
  const { targetId } = deps.route(listener.repoPath);
  if (targetId) {
    await deps.send(targetId, prompt);
    return targetId;
  }
  const started = await deps.startOrchestration(prompt);
  return typeof started === 'string' && started.trim() ? started.trim() : null;
}

/** Spend attribution after a delivered wake. Logged, never re-thrown: the wake already landed. */
function noteListenerWakeSafely(
  listener: DiscoveredListener,
  threadId: string | null,
  prompt: string,
  deps: ListenerWatchDeps,
): void {
  try {
    deps.noteWake?.(listener, threadId, prompt);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    console.error(`[sideboard] listener ${listener.id}: could not record wake for spend: ${detail}`);
  }
}

function startOne(listener: DiscoveredListener, deps: ListenerWatchDeps): void {
  const key = listenerKey(listener.repoPath, listener.id);
  let child: ChildProcess;
  try {
    child = deps.spawn(listener.scriptPath, listener.repoPath);
  } catch {
    return;
  }
  const row: Running = { key, child, listener, deliverChain: Promise.resolve() };
  running.set(key, row);
  if (child.stdout) {
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      // Await prior wake so startup bursts open one orchestration, then queue.
      // Use row.listener so reconcile can refresh expiresAt without restart.
      row.deliverChain = row.deliverChain
        .then(() => acceptListenerLine(row.listener, line, deps))
        .catch(() => {
          // Next line retries. A failed wake does not stop the script.
        });
    });
    child.on('exit', () => {
      rl.close();
      if (running.get(key)?.child === child) running.delete(key);
    });
  } else {
    child.on('exit', () => {
      if (running.get(key)?.child === child) running.delete(key);
    });
  }
  child.stderr?.resume();
}

function killListenerTree(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid != null && pid > 0 && process.platform !== 'win32') {
    try {
      // Negative PID: process group from `detached: true` (sh + script children).
      process.kill(-pid, signal);
      return;
    } catch {
      // fall through to the wrap pid
    }
  }
  try {
    child.kill(signal);
  } catch {
    // already gone
  }
}

function stopOne(row: Running): void {
  killListenerTree(row.child, 'SIGTERM');
}

function realDeps(): ListenerWatchDeps {
  return {
    listListeners: () =>
      discoverRepoListeners(
        listWorkspaces().map((ws) => ({ path: ws.path, name: ws.name })),
      ),
    isEnabled: (repoPath, id) => isRepoListenerEnabled(repoPath, id),
    spawn: (scriptPath, cwd) =>
      // Always via sh so agent-written scripts need not be +x.
      // Strip host Electron/Chromium keys and detach so stop can SIGTERM the group.
      spawn('/bin/sh', [scriptPath], {
        cwd,
        env: stripNestedElectronEnv(process.env),
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(process.platform === 'win32' ? {} : { detached: true }),
      }),
    route: (repoPath) => routeListenerWake(repoPath),
    send: async (threadId, prompt) => {
      const { getOrchestrator } = await import('./orchestrator.js');
      await getOrchestrator().send(threadId, prompt, { followUp: 'queue' });
    },
    startOrchestration: async (prompt) => {
      const { startOrchestration } = await import('./orchestrator.js');
      const defaults = resolveOrchestratorDefaults();
      const thread = await startOrchestration({
        goal: prompt,
        agent: defaults.agent,
        model: defaults.model,
        effort: defaults.effort,
        fast: defaults.fast,
        autonomy: defaults.autonomy,
      });
      return thread.id;
    },
    recordedSpentUsd: (listener) =>
      getListenerSpendForGate(listener.repoPath, listener.id, listener.spendLimitUsd),
    noteWake: (listener, threadId, wakeText) =>
      noteListenerWake({
        repoPath: listener.repoPath,
        id: listener.id,
        threadId,
        wakeText,
      }),
  };
}

/** Settings list: discovered listeners plus enable flag, spend Cap/Spent, and batch buffer. */
export function listRepoListenersForSettings(): RepoListenerSettingsRow[] {
  settleListenerSpent();
  const map = loadListenerEnableMap();
  return discoverRepoListeners(
    listWorkspaces().map((ws) => ({ path: ws.path, name: ws.name })),
  ).map((row) => ({
    ...row,
    enabled: map[listenerKey(row.repoPath, row.id)] === true,
    spentUsd: getListenerSpentUsd(row.repoPath, row.id),
    bufferedCount: listenerBatchBufferedCount(row.repoPath, row.id),
  }));
}
