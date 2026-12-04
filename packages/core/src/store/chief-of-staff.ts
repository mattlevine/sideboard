import { refreshTopChatLabel } from '../orchestrator/coordinator-prompt.js';
import { isChiefOfStaffThread } from '../orchestrator/org-tree.js';
import { applyTopChatLabel } from '../orchestrator/top-chat-label.js';
import type { Thread } from '../types/thread.js';
import { resolveOrchestratorDefaults } from './app-settings.js';
import { createGlobalChat } from './global-workspace.js';
import { listThreads, updateThread } from './thread-store.js';

/**
 * Stored title and goal use the label current at creation; the UI derives the
 * displayed name from top-chat-label.ts. Goal on `sourceRef` (the coordinator turn reminder repeats it every turn,
 * so it survives compaction and new sessions).
 */
export const CHIEF_OF_STAFF_GOAL =
  'Chief of Staff: know the whole fleet, answer "what\'s going on?", and delegate work to the right orchestrator (or create one). Do not do coding work yourself.';

function liveChiefs(): Thread[] {
  return listThreads({ includeArchived: false })
    .filter((t) => t.status !== 'archived' && isChiefOfStaffThread(t))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
}

/** The live Chief of Staff, if any. Never creates. */
export function findChiefOfStaff(): Thread | null {
  const chiefs = liveChiefs();
  // A quota continuation moves the flag to the new tip; prefer a chat that
  // is not the source of another flagged continuation.
  const continuedFrom = new Set(chiefs.map((t) => t.quotaContinuedFromId).filter(Boolean));
  return chiefs.find((t) => !continuedFrom.has(t.id)) ?? chiefs[0] ?? null;
}

/**
 * Find or lazily create the singleton Chief of Staff. Sync find + create is
 * atomic on one event loop; the desktop and an MCP child can still race, so
 * re-check after create and drop the flag from the newer duplicate.
 */
export function ensureChiefOfStaff(): Thread {
  const existing = findChiefOfStaff();
  if (existing) return existing;
  const defaults = resolveOrchestratorDefaults();
  const created = createGlobalChat({
    title: refreshTopChatLabel(),
    sourceRef: applyTopChatLabel(CHIEF_OF_STAFF_GOAL),
    agent: defaults.agent,
    model: defaults.model,
    effort: defaults.effort,
    fast: defaults.fast,
    parentThreadId: null,
    chiefOfStaff: true,
  });
  const winner = liveChiefs()[0] ?? created;
  if (winner.id !== created.id) {
    updateThread(created.id, { chiefOfStaff: false, status: 'archived' });
    return winner;
  }
  return created;
}

/**
 * Parent for a new orchestrator created from the UI, the phone, or MCP without an
 * explicit parent: the Chief of Staff (created on first need).
 */
export function defaultOrchestratorParentId(): string {
  return ensureChiefOfStaff().id;
}
