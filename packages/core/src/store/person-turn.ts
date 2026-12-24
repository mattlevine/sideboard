import { AsyncLocalStorage } from 'node:async_hooks';
import type { Thread } from '../types/thread.js';

/**
 * A message the person sent does not wait for a turn slot
 * (docs/system/agent-orchestration.md "Turn slots"). `Orchestrator.send` cannot
 * tell who calls it, so the person's send paths run their call inside
 * `asPerson`, and the queue entry it writes is flagged in `Thread.queuePerson`.
 * The flag moves and leaves with the entry, as `queueAttachments` does.
 */
const personSend = new AsyncLocalStorage<{ taken: boolean }>();

/**
 * Run a person's own action: the first prompt it queues (or the queued entry it
 * edits or sends now) is theirs. Never wrap an agent's call.
 */
export function asPerson<T>(action: () => T): T {
  return personSend.run({ taken: false }, action);
}

/** For the queue writers only: true once inside `asPerson`, so later sends in the same chain are not the person's. */
export function takePersonSend(): boolean {
  const mark = personSend.getStore();
  if (!mark || mark.taken) return false;
  mark.taken = true;
  return true;
}

/** The chat's queue holds a message from the person that has not started. */
export function personQueued(thread: Pick<Thread, 'queue' | 'queuePerson'>): boolean {
  return Boolean(thread.queuePerson?.slice(0, thread.queue.length).some(Boolean));
}
