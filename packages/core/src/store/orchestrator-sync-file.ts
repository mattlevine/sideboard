import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { appDataDir } from './paths.js';

/**
 * The per-orchestrator sidecar behind the "since your last turn" digest:
 * `<app data>/orchestrator-sync/<id>.json`. A sidecar, not a Thread field, so
 * recording an event never rewrites a chat record the renderer watches. No
 * thread-store import, so `deleteThreadRecord` can call `forgetSyncChat`.
 */

/** What the last delivered digest knew about one reported chat. */
export type SyncChatSnapshot = { status: string; prState: string | null };

export type SyncTurnOutcome = 'completed' | 'failed' | 'canceled' | 'asked';

export type SyncEvent = {
  id: string;
  at: string;
  chatId: string;
} & (
  | {
      kind: 'turn';
      outcome: SyncTurnOutcome;
      /** That turn's own last reply line, or its error. Empty when it left neither. */
      text: string;
    }
  | {
      kind: 'person';
      /** What the person sent (clipped), or the git button they pressed. */
      text: string;
      /** The chat was waiting on the person's answer when they wrote. */
      answered?: boolean;
    }
  | {
      /**
       * A cloud workspace's structured fact (self-hosted-cloud.md §17.3, T11i):
       * `chatId` is the workspace id, `id` the source event id. Never a title,
       * a reply or a question's text, but for `note`: what a cloud agent sent
       * with `notify_orchestrator`, which is untrusted text and labeled so.
       */
      kind: 'cloud';
      fact: 'turn completed' | 'turn failed' | 'turn stopped' | 'archived' | 'waits on the person' | 'started by an assistant' | 'sent you a note';
      note?: string;
    }
);

export type OrchestratorSyncState = {
  /** When the last digest was delivered; null before the first one. */
  since: string | null;
  chats: Record<string, SyncChatSnapshot>;
  /** Undelivered events, oldest first. */
  events: SyncEvent[];
};

/** Oldest events drop past this; the digest says how many it cannot show. */
export const MAX_SYNC_EVENTS = 100;

/** Notes from cloud agents the Lead is told about, per workspace: the newest. */
export const CLOUD_NOTES = 3;

/**
 * The cap drops the oldest local events only. Cloud facts are admitted only
 * while fewer than {@link MAX_SYNC_EVENTS} are pending (orchestrator-sync.ts),
 * and the rest wait in the client's queue (§18.3), so the cap never drops one.
 */
function capEvents(events: SyncEvent[]): SyncEvent[] {
  const local = events.filter((e) => e.kind !== 'cloud');
  const keep = new Set(local.slice(-MAX_SYNC_EVENTS));
  return events.filter((e) => e.kind === 'cloud' || keep.has(e));
}

function syncDir(): string {
  return join(appDataDir(), 'orchestrator-sync');
}

function syncPath(orchestratorId: string): string {
  return join(syncDir(), `${orchestratorId.replace(/[^\w-]/g, '')}.json`);
}

function parse(raw: unknown): OrchestratorSyncState {
  const r = (raw ?? {}) as Partial<OrchestratorSyncState> & { person?: unknown[] };
  const events = Array.isArray(r.events) ? r.events : [];
  // Before turn events existed the file kept person events under `person`.
  const legacy = Array.isArray(r.person) ? r.person.map((e) => ({ ...(e as object), kind: 'person' }) as SyncEvent) : [];
  return {
    since: typeof r.since === 'string' ? r.since : null,
    chats: r.chats && typeof r.chats === 'object' ? r.chats : {},
    events: [...legacy, ...events],
  };
}

export function readOrchestratorSync(orchestratorId: string): OrchestratorSyncState {
  try {
    return parse(JSON.parse(readFileSync(syncPath(orchestratorId), 'utf8')));
  } catch {
    return { since: null, chats: {}, events: [] };
  }
}

export function writeOrchestratorSync(orchestratorId: string, state: OrchestratorSyncState): void {
  mkdirSync(syncDir(), { recursive: true });
  const path = syncPath(orchestratorId);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...state, events: capEvents(state.events) }), 'utf8');
  renameSync(tmp, path);
}

/** Read-modify-write one orchestrator's sidecar. */
export function updateOrchestratorSync(
  orchestratorId: string,
  change: (state: OrchestratorSyncState) => OrchestratorSyncState,
): void {
  writeOrchestratorSync(orchestratorId, change(readOrchestratorSync(orchestratorId)));
}

/**
 * A chat was deleted (History delete, purge): drop its events, previews, and
 * snapshot from every sidecar, so no digest quotes a chat that is gone. Its
 * own sidecar, if it was an orchestrator, goes too. Never throws.
 */
export function forgetSyncChat(chatId: string): void {
  try {
    const dir = syncDir();
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (!name.endsWith('.json')) continue;
      const id = name.slice(0, -'.json'.length);
      if (id === chatId) {
        rmSync(join(dir, name), { force: true });
        continue;
      }
      const state = readOrchestratorSync(id);
      const events = state.events.filter((e) => e.chatId !== chatId);
      if (events.length === state.events.length && !(chatId in state.chats)) continue;
      const { [chatId]: _gone, ...chats } = state.chats;
      writeOrchestratorSync(id, { ...state, chats, events });
    }
  } catch (err) {
    console.warn('[sideboard] could not drop a deleted chat from the orchestrator digest', err);
  }
}
