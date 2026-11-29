import { spawn, type ChildProcess } from 'node:child_process';
import { createInterface } from 'node:readline';
import {
  discoverRepoListeners,
  listenerKey,
  type DiscoveredListener,
} from '../listeners/discover.js';
import { isRepoListenerEnabled, loadListenerEnableMap } from '../listeners/enable.js';
import { formatListenerWakePrompt } from '../listeners/format-wake.js';
import { routeListenerWake } from '../listeners/route.js';
import { isThisProcessDesktopHost } from '../store/desktop-host.js';
import { resolveOrchestratorDefaults } from '../store/app-settings.js';
import { listWorkspaces } from '../store/workspaces.js';

export interface ListenerWatchDeps {
  listListeners(): DiscoveredListener[];
  isEnabled(repoPath: string, id: string): boolean;
  spawn(scriptPath: string, cwd: string): ChildProcess;
  route(repoPath: string): { targetId: string | null };
  send(threadId: string, prompt: string): Promise<void>;
  startOrchestration(prompt: string): Promise<void>;
}

type Running = {
  key: string;
  child: ChildProcess;
  listener: DiscoveredListener;
};

const running = new Map<string, Running>();
let armTimer: ReturnType<typeof setInterval> | null = null;

const RECONCILE_MS = 5_000;

export function stopListenerWatch(): void {
  if (armTimer) clearInterval(armTimer);
  armTimer = null;
  for (const row of [...running.values()]) stopOne(row);
  running.clear();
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
  for (const listener of deps.listListeners()) {
    if (!deps.isEnabled(listener.repoPath, listener.id)) continue;
    wanted.set(listenerKey(listener.repoPath, listener.id), listener);
  }
  for (const [key, row] of [...running.entries()]) {
    if (wanted.has(key)) continue;
    stopOne(row);
    running.delete(key);
  }
  for (const [key, listener] of wanted) {
    const existing = running.get(key);
    if (existing && !existing.child.killed && existing.child.exitCode == null) continue;
    if (existing) {
      stopOne(existing);
      running.delete(key);
    }
    startOne(listener, deps);
  }
}

/** Deliver one stdout line as a prefixed information-only wake. */
export async function deliverListenerEvent(
  listener: DiscoveredListener,
  eventLine: string,
  deps: ListenerWatchDeps,
): Promise<void> {
  if (!deps.isEnabled(listener.repoPath, listener.id)) return;
  const prompt = formatListenerWakePrompt({
    id: listener.id,
    workspaceName: listener.workspaceName,
    eventLine,
  });
  const { targetId } = deps.route(listener.repoPath);
  if (targetId) await deps.send(targetId, prompt);
  else await deps.startOrchestration(prompt);
}

function startOne(listener: DiscoveredListener, deps: ListenerWatchDeps): void {
  const key = listenerKey(listener.repoPath, listener.id);
  let child: ChildProcess;
  try {
    child = deps.spawn(listener.scriptPath, listener.repoPath);
  } catch {
    return;
  }
  const row: Running = { key, child, listener };
  running.set(key, row);
  if (child.stdout) {
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      void deliverListenerEvent(listener, line, deps).catch(() => {
        // Next line retries. A failed queue does not stop the script.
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

function stopOne(row: Running): void {
  try {
    row.child.kill('SIGTERM');
  } catch {
    // already gone
  }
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
      spawn('/bin/sh', [scriptPath], {
        cwd,
        env: process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
      }),
    route: (repoPath) => routeListenerWake(repoPath),
    send: async (threadId, prompt) => {
      const { getOrchestrator } = await import('./orchestrator.js');
      await getOrchestrator().send(threadId, prompt, { followUp: 'queue' });
    },
    startOrchestration: async (prompt) => {
      const { startOrchestration } = await import('./orchestrator.js');
      const defaults = resolveOrchestratorDefaults();
      await startOrchestration({
        goal: prompt,
        agent: defaults.agent,
        model: defaults.model,
        effort: defaults.effort,
        fast: defaults.fast,
        autonomy: defaults.autonomy,
      });
    },
  };
}

/** Settings list: discovered listeners plus current enable flag. */
export function listRepoListenersForSettings(): Array<
  DiscoveredListener & { enabled: boolean }
> {
  const map = loadListenerEnableMap();
  return discoverRepoListeners(
    listWorkspaces().map((ws) => ({ path: ws.path, name: ws.name })),
  ).map((row) => ({
    ...row,
    enabled: map[listenerKey(row.repoPath, row.id)] === true,
  }));
}
