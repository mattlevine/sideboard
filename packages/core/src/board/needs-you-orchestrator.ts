import type { Thread } from '../types/thread.js';

/**
 * Needs you row for an orchestrator that failed. A workspace's error wakes its
 * orchestrator; an orchestrator has no one above it to wake, so its error goes
 * to the person. Callers check that the chat is an orchestrator.
 */
export function orchestratorErrorNeedsYou(
  thread: Pick<Thread, 'status' | 'lastError' | 'updatedAt'>,
): { reason: string; at: string } | null {
  if (thread.status !== 'error' && thread.status !== 'broken') return null;
  return {
    reason: thread.lastError?.trim() || 'The orchestrator stopped with an error.',
    at: thread.updatedAt,
  };
}
