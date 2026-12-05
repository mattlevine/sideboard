import { isRootOrchestratorThread } from '../orchestrator/org-tree.js';
import { TOP_CHAT_LABEL } from '../orchestrator/top-chat-label.js';
import type { Thread } from '../types/thread.js';
import { resolveOrchestratorDefaults } from './app-settings.js';
import { createGlobalChat } from './global-workspace.js';
import { liveContinuationTip } from '../orchestrator/orchestrator-ancestor.js';
import { listThreads, readThread, updateThread } from './thread-store.js';

/**
 * Goal on `sourceRef` (list_org / the org chart show it). The turn reminder
 * carries ROOT_ORCHESTRATOR_ROLE_LINE instead, so older stored wording is harmless.
 */
export const ROOT_ORCHESTRATOR_GOAL = `${TOP_CHAT_LABEL}: front desk for the fleet. Answer "what's going on?" from a fresh list_org, and route work to the orchestrator that owns it or a workspace. Do not do coding work yourself.`;

function liveRoots(): Thread[] {
  return listThreads({ includeArchived: false })
    .filter((t) => t.status !== 'archived' && isRootOrchestratorThread(t))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/**
 * The live Chief of Staff, if any. Never creates. Quota failover copies the
 * flag to each continuation, so follow the oldest live one to its chain tip —
 * the same `liveContinuationTip` wakes and the org chart use.
 */
export function findRootOrchestrator(): Thread | null {
  const first = liveRoots()[0];
  if (!first) return null;
  return liveContinuationTip(first, readThread) ?? first;
}

/**
 * Find or lazily create the singleton Chief of Staff. Sync find + create is
 * atomic on one event loop; the desktop and an MCP child can still race, so
 * re-check after create and drop the flag from the newer duplicate.
 */
export function ensureRootOrchestrator(): Thread {
  const existing = findRootOrchestrator();
  if (existing) return existing;
  const defaults = resolveOrchestratorDefaults();
  const created = createGlobalChat({
    title: TOP_CHAT_LABEL,
    sourceRef: ROOT_ORCHESTRATOR_GOAL,
    agent: defaults.agent,
    model: defaults.model,
    effort: defaults.effort,
    fast: defaults.fast,
    parentThreadId: null,
    rootOrchestrator: true,
  });
  const winner = liveRoots()[0] ?? created;
  if (winner.id !== created.id) {
    updateThread(created.id, { rootOrchestrator: false, status: 'archived' });
    return winner;
  }
  return created;
}

/**
 * Parent for a new orchestrator created from the UI, the phone, or MCP without an
 * explicit parent: the Chief of Staff (created on first need).
 */
export function defaultOrchestratorParentId(): string {
  return ensureRootOrchestrator().id;
}
