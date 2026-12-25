import { randomUUID } from 'node:crypto';
import { personNeedsYouBlock } from '../board/agent-block-view.js';
import { reportTargetOf } from '../orchestrator/report-target.js';
import { clipOneLine } from '../threads/clip-text.js';
import { isOrchestratorThread } from './orchestrator-thread.js';
import { CLOUD_NOTES, MAX_SYNC_EVENTS, updateOrchestratorSync, type SyncTurnOutcome } from './orchestrator-sync-file.js';
import { readThread } from './thread-store.js';
import type { Thread } from '../types/thread.js';

export {
  forgetSyncChat,
  readOrchestratorSync,
  writeOrchestratorSync,
  type OrchestratorSyncState,
  type SyncChatSnapshot,
  type SyncEvent,
  type SyncTurnOutcome,
} from './orchestrator-sync-file.js';

/**
 * What the "since your last turn" digest (`orchestrator/sync-digest.ts`)
 * reports from events, recorded when they happen: each settled turn of a chat
 * an orchestrator hears about (`reportTargetOf`), and what the person did
 * directly in one. Written by the desktop host; the sidecar itself is
 * `orchestrator-sync-file.ts`.
 */

const MAX_EVENT_TEXT = 280;

type Find = (id: string) => Thread | null | undefined;

/** Digest text for a git button the person pressed (desktop or phone). */
export function personGitButtonText(action: string): string {
  return `(pressed the ${action.replace(/-/g, ' ')} button)`;
}

/**
 * The person typed in (or pressed a git button on) a chat an orchestrator
 * hears about: keep it for that orchestrator's next digest. Messages to an
 * orchestrator itself are its own turns, not news. Never throws.
 */
export function recordPersonSyncEvent(
  chat: Pick<Thread, 'id'> | null | undefined,
  text: string,
  opts: { find?: Find; now?: () => string } = {},
): boolean {
  try {
    const find = opts.find ?? readThread;
    const live = chat?.id ? find(chat.id) : null;
    if (!live || isOrchestratorThread(live)) return false;
    const target = reportTargetOf(live, find);
    const clean = clipOneLine(text, MAX_EVENT_TEXT);
    if (!target || !clean) return false;
    // Same rule as Needs you: a question, plan, permission, or decision on screen.
    const answered = personNeedsYouBlock(live) !== null;
    const event = {
      id: randomUUID(),
      at: opts.now?.() ?? new Date().toISOString(),
      chatId: live.id,
      kind: 'person' as const,
      text: clean,
      ...(answered ? { answered: true } : {}),
    };
    updateOrchestratorSync(target.orchestrator.id, (s) => ({ ...s, events: [...s.events, event] }));
    return true;
  } catch (err) {
    console.warn('[sideboard] could not record the person\'s message for the orchestrator digest', err);
    return false;
  }
}

/**
 * A chat's turn settled: record its outcome for `orchestratorId`'s digest, so
 * two turns between that orchestrator's turns show as two, and a failure that
 * left no reply still shows. Returns the event id (wakes carry it), or null
 * when it could not be written. Never throws.
 */
export function recordTurnSyncEvent(input: {
  orchestratorId: string;
  chatId: string;
  outcome: SyncTurnOutcome;
  text: string;
  now?: () => string;
}): string | null {
  try {
    const event = {
      id: randomUUID(),
      at: input.now?.() ?? new Date().toISOString(),
      chatId: input.chatId,
      kind: 'turn' as const,
      outcome: input.outcome,
      text: clipOneLine(input.text, MAX_EVENT_TEXT),
    };
    updateOrchestratorSync(input.orchestratorId, (s) => ({ ...s, events: [...s.events, event] }));
    return event.id;
  } catch (err) {
    console.warn('[sideboard] could not record a turn for the orchestrator digest', err);
    return null;
  }
}

/** A wait delivered these events (`orchestrator/wait-inbox.ts`): the next digest does not repeat them. Never throws. */
export function dropSyncEvents(orchestratorId: string, ids: readonly string[]): void {
  if (ids.length === 0) return;
  const gone = new Set(ids);
  try {
    updateOrchestratorSync(orchestratorId, (s) => ({ ...s, events: s.events.filter((e) => !gone.has(e.id)) }));
  } catch (err) {
    console.warn('[sideboard] could not drop delivered events from the orchestrator digest', err);
  }
}

/**
 * Cloud workspace facts for the Lead's next digest (self-hosted-cloud.md §17.3,
 * §18.3), each once by its source event id, however often a page is applied.
 * New facts are admitted only while fewer than `MAX_SYNC_EVENTS` cloud facts
 * are pending, so the sidecar's cap never drops one. Returns the ids the
 * sidecar now holds (new or already there): the caller keeps every other fact
 * queued, including all of them when the write fails. Never throws.
 */
export function recordCloudSyncEvents(
  orchestratorId: string,
  facts: ({ workspaceId: string } & Pick<Extract<import('./orchestrator-sync-file.js').SyncEvent, { kind: 'cloud' }>, 'id' | 'fact' | 'note'>)[],
  now: () => string = () => new Date().toISOString(),
): string[] {
  let held: string[] = [];
  try {
    updateOrchestratorSync(orchestratorId, (s) => {
      const have = new Set(s.events.map((e) => e.id));
      const room = Math.max(0, MAX_SYNC_EVENTS - s.events.filter((e) => e.kind === 'cloud').length);
      const fresh = facts.filter((f) => !have.has(f.id)).slice(0, room).map((f) => ({ id: f.id, at: now(), chatId: f.workspaceId, kind: 'cloud' as const, fact: f.fact, ...(f.note ? { note: f.note } : {}) }));
      held = facts.filter((f) => have.has(f.id) || fresh.some((x) => x.id === f.id)).map((f) => f.id);
      // The Lead is told each workspace's newest few notes, however many it sends.
      const events = [...s.events, ...fresh];
      const notes = new Map<string, number>();
      const kept = [...events].reverse().filter((e) => {
        if (e.kind !== 'cloud' || e.fact !== 'sent you a note') return true;
        notes.set(e.chatId, (notes.get(e.chatId) ?? 0) + 1);
        return notes.get(e.chatId)! <= CLOUD_NOTES;
      });
      return { ...s, events: kept.reverse() };
    });
  } catch (err) {
    console.warn('[sideboard] could not record cloud facts for the Lead', err);
    return [];
  }
  return held;
}
