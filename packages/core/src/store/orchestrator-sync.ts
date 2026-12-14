import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { personNeedsYouBlock } from '../board/agent-block-view.js';
import { resolveOrchestratorAncestor } from '../orchestrator/orchestrator-ancestor.js';
import { clipOneLine } from '../threads/clip-text.js';
import { isOrchestratorThread } from './orchestrator-thread.js';
import { appDataDir } from './paths.js';
import { readThread } from './thread-store.js';
import type { Thread } from '../types/thread.js';

/**
 * Per-orchestrator state behind the "since your last turn" digest
 * (`orchestrator/sync-digest.ts`): what the last delivered digest knew about
 * each chat the orchestrator owns, and what the person did directly in those
 * chats since. A sidecar (`<app data>/orchestrator-sync/<id>.json`), not a
 * Thread field, so recording an event never rewrites a chat record the
 * renderer watches. Written by the desktop host (person sends, turn
 * delivery); atomic rename, last writer wins.
 */

export type SyncChatSnapshot = { status: string; prState: string | null; turnAt: string | null };

export type PersonSyncEvent = {
  id: string;
  at: string;
  chatId: string;
  /** What the person sent (clipped), or the git button they pressed. */
  text: string;
  /** The chat was waiting on the person's answer when they wrote. */
  answered?: boolean;
};

export type OrchestratorSyncState = {
  /** When the last digest was delivered; null before the first one. */
  since: string | null;
  chats: Record<string, SyncChatSnapshot>;
  person: PersonSyncEvent[];
};

const MAX_PERSON_EVENTS = 30;
const MAX_EVENT_TEXT = 280;

function syncDir(): string {
  return join(appDataDir(), 'orchestrator-sync');
}

function syncPath(orchestratorId: string): string {
  return join(syncDir(), `${orchestratorId.replace(/[^\w-]/g, '')}.json`);
}

export function readOrchestratorSync(orchestratorId: string): OrchestratorSyncState {
  try {
    const raw = JSON.parse(readFileSync(syncPath(orchestratorId), 'utf8')) as Partial<OrchestratorSyncState>;
    return {
      since: typeof raw.since === 'string' ? raw.since : null,
      chats: raw.chats && typeof raw.chats === 'object' ? raw.chats : {},
      person: Array.isArray(raw.person) ? raw.person : [],
    };
  } catch {
    return { since: null, chats: {}, person: [] };
  }
}

export function writeOrchestratorSync(orchestratorId: string, state: OrchestratorSyncState): void {
  mkdirSync(syncDir(), { recursive: true });
  const path = syncPath(orchestratorId);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state), 'utf8');
  renameSync(tmp, path);
}

/** Digest text for a git button the person pressed (desktop or phone). */
export function personGitButtonText(action: string): string {
  return `(pressed the ${action.replace(/-/g, ' ')} button)`;
}

/**
 * The person typed in (or pressed a git button on) a chat an orchestrator
 * owns: keep it for that orchestrator's next digest. Messages to an
 * orchestrator itself are its own turns, not news. Never throws.
 */
export function recordPersonSyncEvent(
  chat: Pick<Thread, 'id'> | null | undefined,
  text: string,
  opts: { find?: (id: string) => Thread | null | undefined; now?: () => string } = {},
): boolean {
  try {
    const find = opts.find ?? readThread;
    const live = chat?.id ? find(chat.id) : null;
    if (!live || isOrchestratorThread(live)) return false;
    const owner = resolveOrchestratorAncestor(live, find);
    const clean = clipOneLine(text, MAX_EVENT_TEXT);
    if (!owner.ok || !clean) return false;
    const state = readOrchestratorSync(owner.orchestrator.id);
    // Same rule as Needs you: a question, plan, permission, or decision on screen.
    const answered = personNeedsYouBlock(live) !== null;
    state.person = [
      ...state.person,
      {
        id: randomUUID(),
        at: opts.now?.() ?? new Date().toISOString(),
        chatId: live.id,
        text: clean,
        ...(answered ? { answered: true } : {}),
      },
    ].slice(-MAX_PERSON_EVENTS);
    writeOrchestratorSync(owner.orchestrator.id, state);
    return true;
  } catch (err) {
    console.warn('[sideboard] could not record the person\'s message for the orchestrator digest', err);
    return false;
  }
}
