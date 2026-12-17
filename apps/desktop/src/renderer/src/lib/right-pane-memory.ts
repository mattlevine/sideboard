import type { ThreadMessage } from '@sideboard-ai/core';
import {
  focusPane,
  restoredRightPaneSession,
  upsertRightPaneTab,
  type RightPaneContent,
  type RightPaneSession,
} from './right-pane';
import {
  chatPaneEntries,
  clearClosedPane,
  getChatPaneLedger,
  mayAutoOpen,
  paneKey,
  retireStaleTabs,
  sessionFromLedger,
  touchTime,
  writeClosedPane,
  writeOpenTabs,
} from './right-pane-ledger';

export type { RightPaneSession };

/**
 * Per-chat right-column state. Memory holds the panes for this app session;
 * the ledger (`right-pane-ledger.ts`) keeps open tabs and closes across restarts.
 * `null` = nothing open; missing = not restored yet this session.
 */
const sessionByThread = new Map<string, RightPaneSession | null>();
/** Per chat: pane key → when it was last presented, updated, or picked (ms). */
const touchedByThread = new Map<string, Map<string, number>>();

function touchedFor(threadId: string): Map<string, number> {
  let touched = touchedByThread.get(threadId);
  if (!touched) {
    touched = new Map(getChatPaneLedger(threadId)?.open ?? []);
    touchedByThread.set(threadId, touched);
  }
  return touched;
}

export function getRememberedRightPaneSession(
  threadId: string,
): RightPaneSession | null | undefined {
  if (!sessionByThread.has(threadId)) return undefined;
  return sessionByThread.get(threadId);
}

/**
 * Store the chat's column. A tab that is new, changed, or newly active counts
 * as touched now; adding a tab also retires stale ones. Returns what to show.
 */
export function rememberRightPaneSession(
  threadId: string,
  session: RightPaneSession | null,
  now = Date.now(),
): RightPaneSession | null {
  const prev = sessionByThread.get(threadId) ?? null;
  const touched = touchedFor(threadId);
  const prevByKey = new Map((prev?.tabs ?? []).map((tab) => [paneKey(tab), tab]));
  let added = false;
  for (const tab of session?.tabs ?? []) {
    const key = paneKey(tab);
    const before = prevByKey.get(key);
    if (!before) added = true;
    const activated = tab.id === session?.activeId && prev?.activeId !== tab.id;
    if (before !== tab || activated) touched.set(key, touchTime(now));
  }
  const next = added ? retireStaleTabs(session, touched, now) : session;
  sessionByThread.set(threadId, next);
  writeOpenTabs(threadId, next, touched);
  return next;
}

/**
 * First open of a chat this app session: the tabs it had open last time, or
 * (never recorded) the newest turn that presented something. Stale tabs retire.
 */
export function restoreRightPaneSession(
  threadId: string,
  messages: readonly ThreadMessage[],
  now = Date.now(),
): RightPaneSession | null {
  const ledger = getChatPaneLedger(threadId);
  const touched = touchedFor(threadId);
  let session: RightPaneSession | null;
  if (ledger) {
    const entries = chatPaneEntries(messages);
    session = sessionFromLedger(ledger, entries);
    // Presented since the person last had this chat open (a turn that ran while
    // the app was closed or the chat was not on screen): open it as a live turn
    // would, unless the person closed that very version.
    const open = new Set((session?.tabs ?? []).map(paneKey));
    for (const entry of [...entries].reverse()) {
      if (entry.at < ledger.at || open.has(entry.key) || !mayAutoOpen(threadId, entry.pane)) continue;
      clearClosedPane(threadId, entry.pane);
      touched.set(entry.key, touchTime(entry.at));
      session = upsertRightPaneTab(session?.tabs ?? [], entry.pane, {
        activate: false,
        activeId: session?.activeId ?? null,
      });
    }
  } else {
    session = restoredRightPaneSession([...messages]);
    if (session) {
      const presentedAt = new Map(chatPaneEntries(messages).map((entry) => [entry.key, entry.at]));
      for (const tab of session.tabs) {
        const key = paneKey(tab);
        touched.set(key, touchTime(presentedAt.get(key) ?? 0));
      }
    }
  }
  const next = retireStaleTabs(session, touched, now, false);
  sessionByThread.set(threadId, next);
  if (ledger || next) writeOpenTabs(threadId, next, touched);
  return next;
}

/** The person closed this tab: it stays closed until a newer version is presented. */
export function rememberClosedRightPane(threadId: string, content: RightPaneContent): void {
  writeClosedPane(threadId, content);
}

/** An agent presented a new version of a closed pane: it may stay open now. */
export function liftRightPaneClose(threadId: string, content: RightPaneContent): void {
  clearClosedPane(threadId, content);
}

/**
 * The person asked for this pane (a link, a chip, the Plan button, the Earlier
 * menu): open or focus it and lift an earlier close.
 */
export function reopenRightPane(
  threadId: string,
  session: RightPaneSession | null,
  pane: RightPaneContent,
  now = Date.now(),
): RightPaneSession {
  clearClosedPane(threadId, pane);
  const next = rememberRightPaneSession(threadId, focusPane(session, pane), now);
  return next ?? focusPane(null, pane);
}

/** Test seam: forget this session's memory (the ledger stays). */
export function forgetRightPaneMemory(): void {
  sessionByThread.clear();
  touchedByThread.clear();
}
