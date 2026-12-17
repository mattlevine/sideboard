import type { ThreadMessage } from '@sideboard-ai/core';
import { mergeAppendableArtifact } from './artifacts';
import {
  extractRightPaneContents,
  isDocumentPane,
  isFilesPane,
  isSchemaPane,
  type RightPaneContent,
  type RightPaneSession,
} from './right-pane';

/**
 * What the side column remembers per chat across restarts: which panes are
 * open, when each was last touched, and which version of a pane the person
 * closed. Panes themselves are not stored; they resolve from the transcript.
 *
 * Close means closed: a closed pane comes back only when the person opens it
 * (a link, a chip, the Earlier menu) or an agent presents a new version of it.
 * Re-rendering old messages presents nothing new, so it reopens nothing.
 */

/** A tab nobody presented, updated, or looked at for a day leaves the column. */
export const RETIRE_AFTER_MS = 24 * 60 * 60 * 1000;
/** The column keeps at most this many tabs; older ones move to Earlier. */
export const MAX_COLUMN_TABS = 5;
/** Touch times are stored to the minute, so a streaming pane does not write every tick. */
const TOUCH_GRAIN_MS = 60 * 1000;
const MAX_CLOSED_PER_CHAT = 200;

function hash(value: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(36);
}

/**
 * Stable identity of a pane across renders, republishes, and restarts. A fence
 * is its turn and index (`anchor`), so it keeps one key while it streams in;
 * an old message without part times falls back to its content.
 */
export function paneKey(pane: RightPaneContent): string {
  if (pane.source === 'fence' && !isFilesPane(pane)) {
    if (pane.anchor) return `fence:${pane.anchor}`;
    if (isSchemaPane(pane)) {
      const { title, resource, records, record } = pane;
      return `fence:${hash(JSON.stringify({ title, schema: resource?.schema, records, record }))}`;
    }
    if (isDocumentPane(pane)) return `fence:${hash(`${pane.title}\n${pane.content}`)}`;
  }
  if (isSchemaPane(pane)) {
    return `schema:${pane.datasource}:${pane.resourceId ?? pane.title}:${pane.recordId ?? ''}`;
  }
  if (isFilesPane(pane)) return `files:${pane.datasource}:${pane.path ?? ''}`;
  return pane.id;
}

/**
 * Which presentation of a pane this is. A republish (a new tool call) is a new
 * version. A log is one artifact for its whole job, and a fence is one
 * presentation however far it has streamed, so neither has later versions:
 * an agent that rewrites a fence writes a new one, which is a new pane.
 */
export function paneVersion(pane: RightPaneContent): string {
  if (pane.source === 'fence') return 'fence';
  if (isDocumentPane(pane) && pane.kind === 'log') return 'log';
  if (pane.presentedBy) return pane.presentedBy;
  if (isDocumentPane(pane)) return hash(pane.content);
  return hash(JSON.stringify(pane));
}

export interface ChatPaneLedger {
  /** Open tabs in strip order, with when each was last touched (ms). */
  open: Array<[key: string, touchedAt: number]>;
  active: string | null;
  /** Panes the person closed, oldest first, with the version they closed. */
  closed: Array<[key: string, version: string]>;
  /** Last write (ms), for pruning chats that no longer exist. */
  at: number;
}

/**
 * Where ledgers live: `right-pane-ledger.json` in the app data dir, through the
 * main process (core `store/right-pane-ledger.ts`), so a Dev app keeps its own.
 */
export interface ChatPaneLedgerBackend {
  load(): Promise<Record<string, unknown>>;
  save(threadId: string, ledger: ChatPaneLedger | null): void;
}

const ipcBackend: ChatPaneLedgerBackend = {
  load: async () =>
    (typeof window !== 'undefined' ? await window.sideboard?.getRightPaneLedgers?.() : undefined) ?? {},
  save: (threadId, ledger) => {
    if (typeof window === 'undefined') return;
    void window.sideboard?.setRightPaneLedger?.(threadId, ledger)?.catch(() => {});
  },
};

let backend: ChatPaneLedgerBackend = ipcBackend;
let cache: Record<string, ChatPaneLedger> = {};
let loaded = false;
const loadListeners = new Set<() => void>();

function isLedger(value: unknown): value is ChatPaneLedger {
  const v = value as ChatPaneLedger | null;
  return Boolean(v && Array.isArray(v.open) && Array.isArray(v.closed));
}

/** Read every chat's ledger once at startup; chats restore their column after this. */
export async function loadChatPaneLedgers(): Promise<void> {
  const next: Record<string, ChatPaneLedger> = {};
  try {
    for (const [id, ledger] of Object.entries(await backend.load())) {
      if (isLedger(ledger)) next[id] = ledger;
    }
  } catch {
    // Start empty: chats fall back to their newest presenting turn.
  }
  cache = { ...next, ...cache };
  loaded = true;
  for (const fn of loadListeners) fn();
}

export function chatPaneLedgersLoaded(): boolean {
  return loaded;
}

export function onChatPaneLedgersLoaded(fn: () => void): () => void {
  loadListeners.add(fn);
  return () => void loadListeners.delete(fn);
}

export function getChatPaneLedger(threadId: string): ChatPaneLedger | undefined {
  return cache[threadId];
}

function sameLedger(a: ChatPaneLedger | undefined, b: ChatPaneLedger): boolean {
  if (!a) return false;
  return (
    a.active === b.active &&
    JSON.stringify(a.open) === JSON.stringify(b.open) &&
    JSON.stringify(a.closed) === JSON.stringify(b.closed)
  );
}

function putLedger(threadId: string, next: Omit<ChatPaneLedger, 'at'>): void {
  const ledger = { ...next, at: Date.now() };
  if (sameLedger(cache[threadId], ledger)) return;
  cache[threadId] = ledger;
  backend.save(threadId, ledger);
}

/** Record the open tabs of a chat (closed versions are kept). */
export function writeOpenTabs(
  threadId: string,
  session: RightPaneSession | null,
  touched: ReadonlyMap<string, number>,
): void {
  const open: Array<[string, number]> = (session?.tabs ?? []).map((tab) => {
    const key = paneKey(tab);
    return [key, touched.get(key) ?? 0];
  });
  const activeTab = session?.tabs.find((tab) => tab.id === session.activeId);
  putLedger(threadId, {
    open,
    active: activeTab ? paneKey(activeTab) : null,
    closed: getChatPaneLedger(threadId)?.closed ?? [],
  });
}

/** The person closed this pane: keep it closed until a newer version is presented. */
export function writeClosedPane(threadId: string, pane: RightPaneContent): void {
  const key = paneKey(pane);
  const prev = getChatPaneLedger(threadId);
  const closed = (prev?.closed ?? []).filter(([k]) => k !== key);
  closed.push([key, paneVersion(pane)]);
  putLedger(threadId, {
    open: (prev?.open ?? []).filter(([k]) => k !== key),
    active: prev?.active === key ? null : (prev?.active ?? null),
    closed: closed.slice(-MAX_CLOSED_PER_CHAT),
  });
}

/** Lift a close (the person opened it, or a new version was presented). */
export function clearClosedPane(threadId: string, pane: RightPaneContent): void {
  const prev = getChatPaneLedger(threadId);
  if (!prev) return;
  const key = paneKey(pane);
  if (!prev.closed.some(([k]) => k === key)) return;
  putLedger(threadId, { ...prev, closed: prev.closed.filter(([k]) => k !== key) });
}

/** The person closed this pane at some version. */
export function isPaneClosed(threadId: string, pane: RightPaneContent): boolean {
  const key = paneKey(pane);
  return Boolean(getChatPaneLedger(threadId)?.closed.some(([k]) => k === key));
}

/**
 * An agent's presentation may open this pane: it was never closed, or this is a
 * different version from the one the person closed.
 */
export function mayAutoOpen(threadId: string, pane: RightPaneContent): boolean {
  const key = paneKey(pane);
  const hit = getChatPaneLedger(threadId)?.closed.find(([k]) => k === key);
  return !hit || hit[1] !== paneVersion(pane);
}

export function touchTime(now: number): number {
  return Math.floor(now / TOUCH_GRAIN_MS) * TOUCH_GRAIN_MS;
}

/**
 * Retire stale tabs: keep tabs touched within a day, at most
 * {@link MAX_COLUMN_TABS} of them, newest first. Strip order is kept. While the
 * chat is on screen the active tab always stays; reopening a chat after a
 * restart (`keepActive: false`) lets a stale active tab go too.
 */
export function retireStaleTabs(
  session: RightPaneSession | null,
  touched: ReadonlyMap<string, number>,
  now: number,
  keepActive = true,
): RightPaneSession | null {
  if (!session?.tabs.length) return session;
  const current = session.tabs.find((tab) => tab.id === session.activeId) ?? null;
  const active = keepActive ? current : null;
  const fresh = session.tabs.filter(
    (tab) => tab === active || now - (touched.get(paneKey(tab)) ?? 0) < RETIRE_AFTER_MS,
  );
  const keep = new Set(
    [...fresh]
      .sort((a, b) => {
        if (a === active) return -1;
        if (b === active) return 1;
        return (touched.get(paneKey(b)) ?? 0) - (touched.get(paneKey(a)) ?? 0);
      })
      .slice(0, MAX_COLUMN_TABS),
  );
  const tabs = session.tabs.filter((tab) => keep.has(tab));
  if (tabs.length === session.tabs.length) return session;
  if (!tabs.length) return null;
  const activeId = current && keep.has(current) ? current.id : tabs[tabs.length - 1]!.id;
  return { tabs, activeId };
}

/** One pane a chat presented: its newest version and when that was presented (ms). */
export interface ChatPaneEntry {
  key: string;
  pane: RightPaneContent;
  /** When the newest version was presented (ms; 0 when unknown). */
  at: number;
}

const messagePanes = new WeakMap<ThreadMessage, { index: number; panes: RightPaneContent[] }>();

function panesOf(message: ThreadMessage, index: number): RightPaneContent[] {
  const hit = messagePanes.get(message);
  if (hit && hit.index === index) return hit.panes;
  const panes =
    message.role === 'agent' || message.role === 'summary'
      ? extractRightPaneContents(message.text, message.parts, `msg-${index}`)
      : [];
  messagePanes.set(message, { index, panes });
  return panes;
}

/**
 * Every pane a transcript presented, one entry per pane (its newest version),
 * newest first. Logs fold their chunks across turns.
 */
export function chatPaneEntries(messages: readonly ThreadMessage[]): ChatPaneEntry[] {
  const byKey = new Map<string, ChatPaneEntry>();
  messages.forEach((message, index) => {
    if (message.origin === 'continue') return;
    // A tool pane was presented when its call started; a fence by the turn's last write.
    const startedAt = new Map<string, number>();
    let turnAt = Date.parse(message.ts) || 0;
    for (const part of message.parts ?? []) {
      if (part.type === 'tool' && typeof part.startedAt === 'number') startedAt.set(part.id, part.startedAt);
      if (typeof part.updatedAt === 'number') turnAt = Math.max(turnAt, part.updatedAt);
    }
    for (const pane of panesOf(message, index)) {
      const key = paneKey(pane);
      const at = (pane.presentedBy && startedAt.get(pane.presentedBy)) || turnAt;
      const prev = byKey.get(key);
      const merged =
        prev && isDocumentPane(prev.pane) && isDocumentPane(pane)
          ? mergeAppendableArtifact(prev.pane, pane)
          : pane;
      byKey.delete(key);
      byKey.set(key, { key, pane: merged, at });
    }
  });
  return [...byKey.values()].reverse();
}

/** Rows the Earlier menu shows at a time; Show more adds another page. */
export const EARLIER_PAGE = 25;

/** The Earlier menu's rows: title matches for `query`, the first `limit`, and how many more match. */
export function earlierArtifactRows(
  entries: readonly ChatPaneEntry[],
  query: string,
  limit: number,
): { rows: ChatPaneEntry[]; more: number } {
  const needle = query.trim().toLowerCase();
  const hits = needle ? entries.filter((entry) => entry.pane.title.toLowerCase().includes(needle)) : [...entries];
  return { rows: hits.slice(0, limit), more: Math.max(0, hits.length - limit) };
}

/** Resolve a remembered open list against the transcript. */
export function sessionFromLedger(
  ledger: ChatPaneLedger,
  entries: readonly ChatPaneEntry[],
): RightPaneSession | null {
  const byKey = new Map(entries.map((entry) => [entry.key, entry.pane]));
  const tabs = ledger.open
    .map(([key]) => byKey.get(key))
    .filter((pane): pane is RightPaneContent => Boolean(pane));
  if (!tabs.length) return null;
  const active = tabs.find((tab) => paneKey(tab) === ledger.active) ?? tabs[tabs.length - 1]!;
  return { tabs, activeId: active.id };
}

/** Test seam: forget what this session loaded, so the next load reads the backend again. */
export function resetChatPaneLedgerCache(next: ChatPaneLedgerBackend = backend): void {
  backend = next;
  cache = {};
  loaded = false;
}
