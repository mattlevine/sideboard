/**
 * Agent-writable USD cap beside `.sideboard/listeners/<id>/run`.
 * File name matches LISTENER_SPEND in discover.ts.
 *
 * Cap reuses the plan spendLimitUsd shape (positive finite USD only).
 * Missing/invalid file = no cap. Host tracks recorded costUsd of wakes this
 * listener started and refuses further wakes at/over the cap. While a capped
 * listener has an unsettled pending wake, further wakes are also refused so a
 * queue burst cannot overrun before costUsd lands. Does not stop or sandbox
 * the run script.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseOrderSpendLimit } from '../order/order-spend.js';
import { appDataDir } from '../store/paths.js';
import { writePrivateFile } from '../store/private-file.js';
import { readThread } from '../store/thread-store.js';
import { isNonTurnAgentText } from '../threads/injected-notices.js';

/** Same as discover.listenerKey — kept local to avoid a discover↔spend cycle. */
function listenerKey(repoPath: string, id: string): string {
  return `${repoPath.replace(/\/+$/, '')}#${id.trim()}`;
}

export type ListenerSpendTarget = {
  repoPath: string;
  id: string;
  spendLimitUsd: number | null;
};

type PendingWake = {
  key: string;
  threadId: string;
  wakeText: string;
  /** ISO time the wake was noted; used to tombstone missing threads. */
  notedAt: string;
};

/** Drop pending rows whose thread stays missing past this age. */
const MISSING_THREAD_TTL_MS = 24 * 60 * 60 * 1000;

type SpentStore = {
  spent: Record<string, number>;
  pending: PendingWake[];
};

type WakeThreadView = {
  status: string;
  messages: Array<{
    role: string;
    text: string;
    origin?: string;
    usage?: { costUsd?: number };
  }>;
};

export function listenerSpentPath(): string {
  return join(appDataDir(), 'listener-spent.json');
}

function emptyStore(): SpentStore {
  return { spent: {}, pending: [] };
}

function loadSpentStore(): SpentStore {
  try {
    const path = listenerSpentPath();
    if (!existsSync(path)) return emptyStore();
    const raw = JSON.parse(readFileSync(path, 'utf8')) as Partial<SpentStore>;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyStore();
    const spent: Record<string, number> = {};
    if (raw.spent && typeof raw.spent === 'object' && !Array.isArray(raw.spent)) {
      for (const [key, value] of Object.entries(raw.spent)) {
        if (
          typeof key === 'string' &&
          key.includes('#') &&
          typeof value === 'number' &&
          Number.isFinite(value) &&
          value >= 0
        ) {
          spent[key] = value;
        }
      }
    }
    const pending: PendingWake[] = [];
    if (Array.isArray(raw.pending)) {
      for (const row of raw.pending) {
        if (!row || typeof row !== 'object') continue;
        const key = typeof row.key === 'string' ? row.key.trim() : '';
        const threadId = typeof row.threadId === 'string' ? row.threadId.trim() : '';
        const wakeText = typeof row.wakeText === 'string' ? row.wakeText : '';
        if (!key.includes('#') || !threadId || !wakeText) continue;
        const notedRaw = typeof row.notedAt === 'string' ? row.notedAt : '';
        const notedAt = Number.isFinite(Date.parse(notedRaw))
          ? notedRaw
          : new Date(0).toISOString();
        pending.push({ key, threadId, wakeText, notedAt });
      }
    }
    return { spent, pending };
  } catch {
    return emptyStore();
  }
}

function saveSpentStore(store: SpentStore): void {
  writePrivateFile(listenerSpentPath(), `${JSON.stringify(store, null, 2)}\n`);
}

/**
 * Parse spend file body into a positive spendLimitUsd.
 * Accepts JSON `{"spendLimitUsd": N}` (full body or first line) or a bare
 * positive number on the first non-empty line. Invalid/empty → null (unlimited).
 */
export function parseListenerSpend(raw: string | null | undefined): number | null {
  if (raw == null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Prefer full-body JSON so pretty-printed agent writes still apply the cap.
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { spendLimitUsd?: unknown };
      const limit = parseOrderSpendLimit(parsed).spendLimitUsd;
      if (limit != null && limit > 0) return limit;
    } catch {
      // Fall through to first-line / bare number.
    }
  }

  const first = trimmed
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!first) return null;

  if (first.startsWith('{')) {
    try {
      const parsed = JSON.parse(first) as { spendLimitUsd?: unknown };
      const limit = parseOrderSpendLimit(parsed).spendLimitUsd;
      return limit != null && limit > 0 ? limit : null;
    } catch {
      return null;
    }
  }

  const asNumber = Number(first);
  if (Number.isFinite(asNumber) && asNumber > 0) return asNumber;
  return null;
}

export function formatListenerSpendUsd(n: number): string {
  return `$${n.toFixed(2)}`;
}

/** True when a positive cap is set and recorded spend is already at/over it. */
export function isListenerSpendExhausted(
  listener: { spendLimitUsd: number | null },
  spentUsd: number,
): boolean {
  const cap = listener.spendLimitUsd;
  if (cap == null || !(cap > 0)) return false;
  const spent = Number.isFinite(spentUsd) && spentUsd > 0 ? spentUsd : 0;
  return spent >= cap;
}

/**
 * Attribute costUsd from a finished wake turn onto the listener ledger.
 * `searchFrom` skips earlier messages so duplicate wake texts bind in order.
 * Returns the cost to add (0 when finished without a billable cost), or null
 * when the wake is still in flight / not yet visible. Missing thread is handled
 * by settleListenerSpent (TTL), not here.
 */
export function costUsdFromWakeThread(
  wakeText: string,
  thread: WakeThreadView | null,
  searchFrom = 0,
): { cost: number | null; nextFrom: number } {
  if (!thread) return { cost: null, nextFrom: searchFrom };
  const msgs = thread.messages ?? [];
  const start = Number.isFinite(searchFrom) && searchFrom > 0 ? Math.floor(searchFrom) : 0;
  const wakeIdx = msgs.findIndex(
    (m, i) => i >= start && m.role === 'user' && m.text === wakeText,
  );
  if (wakeIdx < 0) {
    // Prompt not persisted yet — keep waiting while the chat is live.
    if (thread.status === 'running' || thread.status === 'queued') {
      return { cost: null, nextFrom: start };
    }
    return { cost: 0, nextFrom: start };
  }
  // Skip injected Slack notices / quota notes / continue keep-alives — they are
  // not the billed wake turn. Settling on them drops the pending reservation.
  let agentIdx = -1;
  for (let i = wakeIdx + 1; i < msgs.length; i++) {
    const m = msgs[i]!;
    if (m.role !== 'agent') continue;
    if (isNonTurnAgentText(m.text, m.origin)) continue;
    agentIdx = i;
    break;
  }
  if (agentIdx < 0) {
    if (thread.status === 'running' || thread.status === 'queued') {
      return { cost: null, nextFrom: start };
    }
    return { cost: 0, nextFrom: wakeIdx + 1 };
  }
  const cost = msgs[agentIdx]?.usage?.costUsd;
  if (typeof cost === 'number' && Number.isFinite(cost) && cost > 0) {
    return { cost, nextFrom: agentIdx + 1 };
  }
  // Real agent row is present but costUsd has not landed yet — wait while live.
  if (thread.status === 'running' || thread.status === 'queued') {
    return { cost: null, nextFrom: start };
  }
  return { cost: 0, nextFrom: agentIdx + 1 };
}

/** Fold finished pending wakes into spentUsd; leave in-flight rows. */
export function settleListenerSpent(opts?: {
  readThreadById?: (threadId: string) => WakeThreadView | null;
  nowMs?: number;
}): void {
  const store = loadSpentStore();
  if (store.pending.length === 0) return;
  const read = opts?.readThreadById ?? ((id: string) => readThread(id));
  const nowMs = opts?.nowMs ?? Date.now();
  const nextPending: PendingWake[] = [];
  const searchFromByThread = new Map<string, number>();
  let changed = false;
  for (const row of store.pending) {
    let thread: WakeThreadView | null = null;
    try {
      thread = read(row.threadId);
    } catch {
      thread = null;
    }
    if (!thread) {
      const notedMs = Date.parse(row.notedAt);
      const ageMs = Number.isFinite(notedMs) ? nowMs - notedMs : MISSING_THREAD_TTL_MS;
      if (ageMs >= MISSING_THREAD_TTL_MS) {
        // Deleted / never-written thread: drop without attributing cost.
        changed = true;
        continue;
      }
      nextPending.push(row);
      continue;
    }
    const from = searchFromByThread.get(row.threadId) ?? 0;
    const { cost, nextFrom } = costUsdFromWakeThread(row.wakeText, thread, from);
    searchFromByThread.set(row.threadId, nextFrom);
    if (cost == null) {
      nextPending.push(row);
      continue;
    }
    store.spent[row.key] = (store.spent[row.key] ?? 0) + cost;
    changed = true;
  }
  if (!changed && nextPending.length === store.pending.length) return;
  store.pending = nextPending;
  saveSpentStore(store);
}

/** Settled USD for wakes this listener started (Settings Cap/Spent). */
export function getListenerSpentUsd(repoPath: string, id: string): number {
  settleListenerSpent();
  const key = listenerKey(repoPath, id);
  const value = loadSpentStore().spent[key] ?? 0;
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * USD figure for the deliver gate. When a positive cap is set and this listener
 * still has an unsettled pending wake, returns the cap so further wakes are
 * refused until that turn settles (prevents queue overshoot).
 */
export function getListenerSpendForGate(
  repoPath: string,
  id: string,
  spendLimitUsd: number | null | undefined,
): number {
  settleListenerSpent();
  const key = listenerKey(repoPath, id);
  const store = loadSpentStore();
  const spent = store.spent[key] ?? 0;
  const settled = Number.isFinite(spent) && spent > 0 ? spent : 0;
  const cap =
    typeof spendLimitUsd === 'number' && Number.isFinite(spendLimitUsd) && spendLimitUsd > 0
      ? spendLimitUsd
      : null;
  if (cap != null && store.pending.some((row) => row.key === key)) return cap;
  return settled;
}

/** Remember a delivered wake so its turn costUsd can be attributed later. */
export function noteListenerWake(input: {
  repoPath: string;
  id: string;
  threadId: string | null | undefined;
  wakeText: string;
}): void {
  const threadId = input.threadId?.trim();
  const wakeText = input.wakeText;
  if (!threadId || !wakeText) return;
  const key = listenerKey(input.repoPath, input.id);
  if (!key.includes('#')) return;
  const store = loadSpentStore();
  store.pending.push({
    key,
    threadId,
    wakeText,
    notedAt: new Date().toISOString(),
  });
  saveSpentStore(store);
}

/** Test / Settings helper: set recorded spent without a wake (or bump after settle). */
export function setListenerSpentUsdForTests(repoPath: string, id: string, spentUsd: number): void {
  const key = listenerKey(repoPath, id);
  const store = loadSpentStore();
  if (!Number.isFinite(spentUsd) || spentUsd <= 0) delete store.spent[key];
  else store.spent[key] = spentUsd;
  saveSpentStore(store);
}

export function resetListenerSpentForTests(): void {
  saveSpentStore(emptyStore());
}
