import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { leadDir } from './fence-file.js';
import type { CloudRan, ReturnedQueue } from './handback-chats.js';
import type { ReturnedFiles } from './handback-files.js';

/**
 * What one return has done here, saved before the Mac says it is done
 * (docs/system/self-hosted-cloud.md §25.3, F11). The rest (queued messages,
 * cut-off chats, the Lead's wake, the card) happens only once the host has
 * given the lead back; if its answer is lost, this record finishes it.
 */

export type AppliedFiles = Extract<ReturnedFiles, { status: 'ok' | 'diverged' }>;

export type ReturnRecord<Card> = {
  path: string;
  workspaceId: string;
  /** The takeover's number: a record for another one is finished before this one starts. */
  epoch: number;
  /** The cloud's snapshot already in this checkout: a retry merges from it, never from where the cloud started. */
  files?: { snapshot: string; result: AppliedFiles };
  card: Card | null;
  cut: string[];
  queued: ReturnedQueue[];
  ran: CloudRan[];
  chats: string[];
};

const file = (dir: string) => join(leadDir(dir), 'returning.json');

export function readReturns<Card>(dir: string): Record<string, ReturnRecord<Card>> {
  try {
    return JSON.parse(readFileSync(file(dir), 'utf8')) as Record<string, ReturnRecord<Card>>;
  } catch {
    return {};
  }
}

export function writeReturn<Card>(dir: string, key: string, record: ReturnRecord<Card> | null): void {
  const all = readReturns<Card>(dir);
  if (record) all[key] = record;
  else if (all[key]) delete all[key];
  else return;
  mkdirSync(leadDir(dir), { recursive: true, mode: 0o700 });
  writeFileSync(`${file(dir)}.tmp`, `${JSON.stringify(all)}\n`, { mode: 0o600 });
  renameSync(`${file(dir)}.tmp`, file(dir));
}

/** Two applies of one return: what either left for the person stays said. */
export function joinApplied(before: AppliedFiles | undefined, now: AppliedFiles): AppliedFiles {
  if (!before || now.status === 'diverged') return now;
  if (before.status === 'diverged') return before;
  const union = (a: string[], b: string[]) => [...new Set([...a, ...b])];
  return { status: 'ok', held: union(before.held, now.held), gitState: before.gitState || now.gitState, conflicts: union(before.conflicts, now.conflicts) };
}

/** What waits to be queued, with texts already waiting said once. */
export function joinQueued(before: ReturnedQueue[], now: ReturnedQueue[]): ReturnedQueue[] {
  const out = new Map(before.map((q) => [q.chatId, [...q.texts]]));
  for (const q of now) {
    const texts = out.get(q.chatId) ?? [];
    for (const t of q.texts) if (!texts.includes(t)) texts.push(t);
    out.set(q.chatId, texts);
  }
  return [...out].map(([chatId, texts]) => ({ chatId, texts }));
}

export function joinRan(before: CloudRan[], now: CloudRan[]): CloudRan[] {
  const out = new Map(before.map((r) => [r.chatId, r]));
  for (const r of now) out.set(r.chatId, r);
  return [...out.values()];
}
