import type { ThreadAttachment } from '../types/thread.js';

/**
 * Move composer staging off the chip tray. Send must do this immediately —
 * waiting until `runTurn` leaves the image chip in the box (and a refresh
 * between appendMessage and the old clear can put it back).
 */
export function consumeComposerAttachments(thread: {
  attachments: ThreadAttachment[];
}): {
  attachments: ThreadAttachment[];
  consumed: ThreadAttachment[];
} {
  return {
    attachments: [],
    consumed: [...thread.attachments],
  };
}

/**
 * Attachments the next non-continue turn should send, then drop.
 * Only the parked send snapshot counts. Leftover composer files arrived
 * after send and belong to the next message — do not steal them.
 */
export function takePendingTurnAttachments(thread: {
  pendingTurnAttachments?: ThreadAttachment[];
}): ThreadAttachment[] {
  return [...(thread.pendingTurnAttachments ?? [])];
}

/** Append files the turn did not already have. Same id is kept once, earlier copy wins. */
export function mergeTurnAttachments(
  base: ThreadAttachment[] | undefined,
  extra: ThreadAttachment[] | undefined,
): ThreadAttachment[] {
  const next: ThreadAttachment[] = [];
  const seen = new Set<string>();
  for (const att of [...(base ?? []), ...(extra ?? [])]) {
    if (seen.has(att.id)) continue;
    seen.add(att.id);
    next.push(att);
  }
  return next;
}

/** Order-sensitive id compare for “did this follow-up add a file?” */
export function sameTurnAttachments(
  a: ThreadAttachment[] | undefined,
  b: ThreadAttachment[] | undefined,
): boolean {
  const left = a ?? [];
  const right = b ?? [];
  if (left.length !== right.length) return false;
  return left.every((att, i) => att.id === right[i]?.id);
}

/** Keep `queueAttachments` the same length as `queue`. Missing slots are empty. */
export function alignQueueAttachments(
  queueLength: number,
  existing?: ThreadAttachment[][],
): ThreadAttachment[][] {
  const next = (existing ?? []).slice(0, queueLength).map((slot) => [...(slot ?? [])]);
  while (next.length < queueLength) next.push([]);
  return next;
}

/**
 * `queuePerson` flags the entries the person sent, and moves with them like the
 * attachments do. Undefined when none is, which also clears it in a patch: a
 * caller that forgets to pass it drops the priority rather than moving it to
 * another entry.
 */
export function alignQueuePerson(queueLength: number, existing?: boolean[]): boolean[] {
  return Array.from({ length: queueLength }, (_, i) => Boolean(existing?.[i]));
}

export function packQueuePerson(flags: boolean[]): boolean[] | undefined {
  return flags.some(Boolean) ? flags : undefined;
}

export function appendQueuedItem(
  queue: string[],
  queueAttachments: ThreadAttachment[][] | undefined,
  prompt: string,
  attachments: ThreadAttachment[] = [],
  queuePerson?: boolean[],
  fromPerson = false,
): { queue: string[]; queueAttachments: ThreadAttachment[][]; queuePerson?: boolean[] } {
  return {
    queue: [...queue, prompt],
    queueAttachments: [...alignQueueAttachments(queue.length, queueAttachments), [...attachments]],
    queuePerson: packQueuePerson([...alignQueuePerson(queue.length, queuePerson), fromPerson]),
  };
}

export function prependQueuedItem(
  queue: string[],
  queueAttachments: ThreadAttachment[][] | undefined,
  prompt: string,
  attachments: ThreadAttachment[] = [],
  queuePerson?: boolean[],
): { queue: string[]; queueAttachments: ThreadAttachment[][]; queuePerson?: boolean[] } {
  return {
    queue: [prompt, ...queue],
    queueAttachments: [[...attachments], ...alignQueueAttachments(queue.length, queueAttachments)],
    queuePerson: packQueuePerson([false, ...alignQueuePerson(queue.length, queuePerson)]),
  };
}

export function removeQueuedItem(
  queue: string[],
  queueAttachments: ThreadAttachment[][] | undefined,
  index: number,
  queuePerson?: boolean[],
): { queue: string[]; queueAttachments: ThreadAttachment[][]; queuePerson?: boolean[] } {
  const aligned = alignQueueAttachments(queue.length, queueAttachments);
  const person = alignQueuePerson(queue.length, queuePerson);
  return {
    queue: queue.filter((_, i) => i !== index),
    queueAttachments: aligned.filter((_, i) => i !== index),
    queuePerson: packQueuePerson(person.filter((_, i) => i !== index)),
  };
}

export function moveQueuedItemToFront(
  queue: string[],
  queueAttachments: ThreadAttachment[][] | undefined,
  index: number,
  queuePerson?: boolean[],
): { queue: string[]; queueAttachments: ThreadAttachment[][]; queuePerson?: boolean[] } {
  const aligned = alignQueueAttachments(queue.length, queueAttachments);
  const person = alignQueuePerson(queue.length, queuePerson);
  return {
    queue: [queue[index]!, ...queue.filter((_, i) => i !== index)],
    queueAttachments: [aligned[index] ?? [], ...aligned.filter((_, i) => i !== index)],
    queuePerson: packQueuePerson([person[index] ?? false, ...person.filter((_, i) => i !== index)]),
  };
}

export function shiftQueuedItem(
  queue: string[],
  queueAttachments: ThreadAttachment[][] | undefined,
  queuePerson?: boolean[],
): {
  prompt: string;
  attachments: ThreadAttachment[];
  queue: string[];
  queueAttachments: ThreadAttachment[][];
  queuePerson?: boolean[];
} | null {
  if (queue.length === 0) return null;
  const aligned = alignQueueAttachments(queue.length, queueAttachments);
  return {
    prompt: queue[0]!,
    attachments: aligned[0] ?? [],
    queue: queue.slice(1),
    queueAttachments: aligned.slice(1),
    queuePerson: packQueuePerson(alignQueuePerson(queue.length, queuePerson).slice(1)),
  };
}
