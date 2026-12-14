import { personNeedsYouBlock } from '../board/agent-block-view.js';
import { orderPrNumber } from '../order/order-model.js';
import {
  readOrchestratorSync,
  writeOrchestratorSync,
  type OrchestratorSyncState,
  type SyncChatSnapshot,
} from '../store/orchestrator-sync.js';
import { isOrchestratorThread } from '../store/orchestrator-thread.js';
import { findThreadByRef, listThreads } from '../store/thread-store.js';
import { chatLinkUrl } from '../threads/chat-link.js';
import { clipOneLine } from '../threads/clip-text.js';
import { lastAgentReply } from '../threads/injected-notices.js';
import type { MessagePart, Thread } from '../types/thread.js';
import { chatLink } from './child-halt.js';
import { isWaitForTurnToolName, observeChild } from './child-turn-wake.js';
import { resolveOrchestratorAncestor } from './orchestrator-ancestor.js';
import { markPeerNotesDelivered, peekPeerNotesForTurn } from './peer-notes.js';
import { threadTaskState, type TaskState } from './task-state.js';

/**
 * "Since your last turn": what changed in the chats an orchestrator owns
 * between its turns, carried on its turn reminder so its picture is never
 * stale — turns that finished, PRs merged or closed, chats stopped or
 * archived, what the person wrote directly in those chats, questions still
 * waiting on the person, and a wait the previous turn lost to an interrupt.
 * Built from the chat records against the snapshot the last delivered digest
 * saved (`store/orchestrator-sync.ts`), so a restart loses nothing. A turn the
 * orchestrator already read with `wait_for_turn` / `get_turn_result` is not
 * repeated (same check as the turn-end wake, `observeChild`).
 */

export const MAX_DIGEST_LINES = 12;
const PREVIEW_CHARS = 140;

const OUTCOME_WORD: Record<TaskState, string> = {
  completed: 'completed',
  failed: 'failed',
  canceled: 'stopped before finishing',
  'input-required': 'asked the person a question',
  submitted: 'queued',
  working: 'working',
};

/** The previous turn ended inside a wait_for_turn that never returned (a steer or Stop cut it off). */
export function interruptedWaitRef(parts: readonly MessagePart[] | undefined): string | null {
  const tools = (parts ?? []).filter((p): p is Extract<MessagePart, { type: 'tool' }> => p.type === 'tool' && !p.parentId);
  const last = tools.at(-1);
  if (!last || !isWaitForTurnToolName(last.name)) return null;
  const cut = last.status === 'running' || (last.status === 'error' && /connection closed|aborted|interrupted/i.test(last.result ?? ''));
  const ref = typeof last.input?.ref === 'string' ? last.input.ref.trim() : '';
  return cut && ref ? ref : null;
}

export type SyncDigestInput = {
  orchestrator: Thread;
  /** Chats this orchestrator owns (`ownedChats`), archived ones included. */
  owned: readonly Thread[];
  state: OrchestratorSyncState;
  find: (id: string) => Thread | null | undefined;
  now?: string;
};

export type SyncDigest = {
  block: string | null;
  /** State to save once the turn that carries `block` has started. */
  next: OrchestratorSyncState;
  /** Person events `block` carried (removed from the sidecar on delivery). */
  deliveredPersonIds: string[];
};

export function buildSyncDigest(input: SyncDigestInput): SyncDigest {
  const { orchestrator: orch, state, find } = input;
  const now = input.now ?? new Date().toISOString();
  const lastOwn = lastAgentReply(orch.messages);
  const since = state.since ?? lastOwn?.ts ?? null;
  const after = (iso: string | null | undefined): boolean => Boolean(iso && since && iso > since);
  // What the orchestrator read since then: its own tool calls.
  const ownParts = orch.messages.filter((m) => m.role === 'agent' && after(m.ts)).flatMap((m) => m.parts ?? []);
  const resolveRef = (ref: string) => findThreadByRef(ref)?.id ?? null;
  const lines: string[] = [];
  const asks: string[] = [];
  const chats: Record<string, SyncChatSnapshot> = {};

  const cutRef = interruptedWaitRef(lastOwn?.parts);
  if (cutRef) {
    const target = findThreadByRef(cutRef);
    const name = target ? chatLink(target) : `\`${cutRef}\``;
    lines.push(`- Your previous turn was cut off during wait_for_turn on ${name} ("Connection closed" there was that interruption, not the chat failing). Restart that wait if you still need it.`);
  }
  for (const e of state.person) {
    const c = find(e.chatId);
    lines.push(`- The person ${e.answered ? 'answered' : 'wrote'} in ${c ? chatLink(c) : chatLinkUrl(e.chatId)}: "${clipOneLine(e.text, PREVIEW_CHARS)}"`);
  }

  for (const c of input.owned) {
    const prev = state.chats[c.id];
    if (c.status === 'archived' && !prev && !after(c.archivedAt)) continue;
    const reply = lastAgentReply(c.messages);
    const turnAt = reply?.ts ?? null;
    chats[c.id] = { status: c.status, prState: c.prState ?? null, turnAt };
    const facts: string[] = [];
    const live = c.status === 'running' || c.status === 'queued';
    const newTurn = !live && turnAt && (prev ? prev.turnAt !== turnAt : after(turnAt));
    if (newTurn && observeChild(ownParts, c.id, Date.parse(turnAt), resolveRef) !== 'seen') {
      const outcome = threadTaskState(c, false);
      // A reply ends with its outcome (a review's verdict, a PR link): preview the last line.
      const lastLine = reply?.text.split('\n').map((l) => l.trim()).filter(Boolean).at(-1);
      const said = clipOneLine(outcome === 'failed' ? c.lastError : lastLine, PREVIEW_CHARS);
      facts.push(`turn ${OUTCOME_WORD[outcome]}${said ? `: "${said}"` : ''}`);
    }
    if ((c.prState === 'MERGED' || c.prState === 'CLOSED') && (prev ? prev.prState !== c.prState : after(c.updatedAt))) {
      const n = orderPrNumber(c);
      facts.push(`${n ? `PR #${n}` : 'PR'} ${c.prState.toLowerCase()}`);
    }
    if (c.status === 'archived' && (prev ? prev.status !== 'archived' : after(c.archivedAt))) facts.push('archived');
    if (c.status === 'stopped' && prev && prev.status !== 'stopped' && !facts.some((f) => f.startsWith('turn stopped'))) {
      facts.push('stopped');
    }
    if (facts.length) lines.push(`- ${chatLink(c)} — ${facts.join('; ')}`);
    const waiting = c.status === 'archived' ? null : personNeedsYouBlock(c);
    if (waiting) asks.push(`- ${chatLink(c)} waits on the person: ${clipOneLine(waiting.reason, PREVIEW_CHARS)}`);
  }

  const all = [...lines, ...(asks.length ? ['Still waiting on the person:', ...asks] : [])];
  const shown = all.length > MAX_DIGEST_LINES ? all.slice(0, MAX_DIGEST_LINES - 1) : all;
  if (shown.length < all.length) shown.push(`- …and ${all.length - shown.length} more (list_chats / list_org).`);
  const block = shown.length
    ? [
        'Since your last turn (information, not a request; read get_turn_result before you report a chat\'s outcome):',
        ...shown,
      ].join('\n')
    : null;
  return {
    block,
    next: { since: now, chats, person: [] },
    deliveredPersonIds: state.person.map((e) => e.id),
  };
}

/** Chats `orchestrator` owns (`resolveOrchestratorAncestor`), archived ones included. */
export function ownedChats(
  orchestrator: Pick<Thread, 'id'>,
  threads: readonly Thread[] = listThreads({ includeArchived: true }),
): { owned: Thread[]; find: (id: string) => Thread | undefined } {
  const byId = new Map(threads.map((t) => [t.id, t] as const));
  const find = (id: string) => byId.get(id);
  const owned = threads.filter((t) => {
    if (t.id === orchestrator.id || !(t.parentThreadId || t.reviewRequestedBy)) return false;
    const r = resolveOrchestratorAncestor(t, find);
    return r.ok && r.orchestrator.id === orchestrator.id;
  });
  return { owned, find };
}

/** Build this turn's digest. `commit` saves the snapshot; call it once the agent started. */
export function peekSyncDigest(
  orchestrator: Thread,
  opts: { now?: string } = {},
): { block: string | null; commit: () => void } {
  const { owned, find } = ownedChats(orchestrator);
  const digest = buildSyncDigest({ orchestrator, owned, state: readOrchestratorSync(orchestrator.id), find, now: opts.now });
  const commit = () => {
    // Person events recorded while this turn started stay for the next one.
    const delivered = new Set(digest.deliveredPersonIds);
    writeOrchestratorSync(orchestrator.id, {
      ...digest.next,
      person: readOrchestratorSync(orchestrator.id).person.filter((e) => !delivered.has(e.id)),
    });
  };
  return { block: digest.block, commit };
}

/**
 * Everything an orchestration turn's reminder carries besides its identity:
 * peer notes and the since-your-last-turn digest. Both are marked delivered
 * only once the agent process has started (`deliver`, idempotent), so a turn
 * that never spawned leaves them for the next one. Never throws.
 */
export function peekOrchestratorTurnInbox(
  thread: Thread,
  onDelivered?: () => void,
): { block: string | null; deliver: () => void } | null {
  if (!isOrchestratorThread(thread)) return null;
  const notes = peekPeerNotesForTurn(thread);
  let digest: ReturnType<typeof peekSyncDigest> | null = null;
  try {
    digest = peekSyncDigest(thread);
  } catch (err) {
    console.warn('[sideboard] orchestrator digest skipped', err);
  }
  let delivered = false;
  return {
    block: [notes?.block, digest?.block].filter(Boolean).join('\n') || null,
    deliver: () => {
      if (delivered) return;
      delivered = true;
      if (notes) void markPeerNotesDelivered(notes.delivery).catch(() => undefined);
      try {
        digest?.commit();
      } catch (err) {
        console.warn('[sideboard] orchestrator digest not saved', err);
      }
      onDelivered?.();
    },
  };
}
