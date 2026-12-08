import { resolveOrchestratorAncestor, type AncestorNode } from '../orchestrator/orchestrator-ancestor.js';
import type { Thread } from '../types/thread.js';

/**
 * Needs you row for an orchestrator that failed. A workspace's error wakes its
 * orchestrator, and so does a sub-orchestrator's; only an orchestrator with no
 * live orchestrator above it has no one to wake, so its error goes to the
 * person. Callers check that the chat is an orchestrator; `find` looks up its
 * parents (the same resolver wakes use).
 */
export function orchestratorErrorNeedsYou<T extends AncestorNode>(
  thread: T & Pick<Thread, 'lastError' | 'updatedAt'>,
  find: (id: string) => T | null | undefined,
): { reason: string; at: string } | null {
  if (thread.status !== 'error' && thread.status !== 'broken') return null;
  if (resolveOrchestratorAncestor(thread, find).ok) return null;
  return {
    reason: thread.lastError?.trim() || 'The orchestrator stopped with an error.',
    at: thread.updatedAt,
  };
}
