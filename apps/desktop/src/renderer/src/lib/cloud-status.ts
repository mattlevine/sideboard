import { useSyncExternalStore } from 'react';
import type { CloudNote, CloudNotice, CloudRow, MacCloudStatus } from '@sideboard-ai/core';
import { ipcSnapshotStore } from './ipc-snapshot-store';

/**
 * This Mac's client role for its self-hosted cloud host: the approval view for
 * Needs you and the last Lock my cloud results. Null when no cloud host was
 * deployed from this Mac.
 */
const store = ipcSnapshotStore<MacCloudStatus | null>(
  null,
  () => window.sideboard.getCloudStatus?.(),
  (apply) => window.sideboard.onCloudChanged?.(apply),
);

export function useCloudStatus(): MacCloudStatus | null {
  return store.use();
}

/** Cloud workspace rows, one poll for the Needs you list and the counts. */
export type ListedCloudRow = CloudRow & {
  answered: Record<string, string>;
  waitingNotes?: CloudNote[];
  /** By chat id, the chat of this Mac a copy is (mac-rows.ts). */
  own?: Record<string, string>;
  /** Chats no chat of this Mac stands for; `working`: those of them a turn is running in. */
  alone?: string[];
  working?: string[];
};
const ROWS_POLL_MS = 5000;
const readRows = () => window.sideboard.listCloudRows?.();
const rowStore = ipcSnapshotStore<ListedCloudRow[]>([], readRows, (apply) => {
  const pull = () => void readRows()?.then(apply).catch(() => undefined);
  setInterval(pull, ROWS_POLL_MS);
});

export function useCloudRowList(): ListedCloudRow[] {
  return rowStore.use();
}

export function refreshCloudRows(): void {
  void readRows()?.then(rowStore.apply).catch(() => undefined);
}

/** True when the cloud host needs this person: an Approve, a key mismatch, an MCP sign-in that stopped working there, an `mcp-write` ask, a sign-in it asks for, a message from the phone that waits for a yes, chats not yet copied, or an assistant's consent, merge or archive (S3b, answered on the phone). */
export function cloudNeedsYou(status: MacCloudStatus | null): boolean {
  return (
    status?.view.kind === 'approve' ||
    status?.view.kind === 'mismatch' ||
    Boolean(status?.askToCopy) ||
    status?.copyingNotice === true ||
    Object.values(status?.mcpShare?.servers ?? {}).some((s) => s.state === 'needs-sign-in') ||
    (status?.asks?.length ?? 0) > 0 ||
    (status?.signIns?.length ?? 0) > 0 ||
    (status?.queued?.length ?? 0) > 0 ||
    (status?.consents?.length ?? 0) > 0 ||
    (status?.writeAsks?.length ?? 0) > 0 ||
    returnsToLookAt(status).length > 0
  );
}

/** F11: work that came back from the cloud, or could not yet, with something for this person to do or read. */
export function returnsToLookAt(status: MacCloudStatus | null) {
  return (status?.lead ?? []).filter((v) => v.state === 'returned' || (v.pending && !v.onChat));
}

/** Notices this Mac dismissed (the host keeps them): one store, so Needs you and the notices row agree. */
const DISMISSED_KEY = 'sideboard.cloud.dismissedNotices';
let dismissed: readonly string[] = readDismissed();
const dismissedListeners = new Set<() => void>();

function readDismissed(): string[] {
  try {
    const raw = JSON.parse(globalThis.localStorage?.getItem(DISMISSED_KEY) ?? '[]') as unknown;
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

export function useDismissedNotices(): readonly string[] {
  return useSyncExternalStore((fn) => (dismissedListeners.add(fn), () => void dismissedListeners.delete(fn)), () => dismissed, () => dismissed);
}

/** This raise of a notice: a host reuses ids, so a dismissal is of the raise. An older host does not say which. */
const noticeKey = (n: CloudNotice): string => (n.raised ? `${n.askId}@${n.raised}` : n.askId);

/** Hide one notice on this Mac. Only what the host still lists is kept, so the list does not grow forever. */
export function dismissNotice(notice: CloudNotice, live: readonly CloudNotice[]): void {
  const key = noticeKey(notice);
  dismissed = [...dismissed.filter((id) => id !== key && live.some((n) => noticeKey(n) === id)), key];
  globalThis.localStorage?.setItem(DISMISSED_KEY, JSON.stringify(dismissed));
  for (const fn of dismissedListeners) fn();
}

/** Tests: start from what localStorage holds. */
export function reloadDismissedNotices(): void {
  dismissed = readDismissed();
}

export function visibleNotices(notices: readonly CloudNotice[], hidden: readonly string[]): CloudNotice[] {
  return notices.filter((n) => !hidden.includes(noticeKey(n)));
}

/**
 * The cloud section has something to show in Needs you: something that needs this person,
 * or a notice not dismissed here (information, so it does not count in the badge). Shared
 * by every cloud card kind, so none hides behind "Nothing needs you".
 */
export function cloudHasRows(status: MacCloudStatus | null, hidden: readonly string[] = []): boolean {
  const mcp = status?.mcpShare;
  const sharing = Boolean(mcp?.notice) || Boolean(status?.connections?.notice) || Object.values(mcp?.servers ?? {}).some((s) => s.state === 'signing-in');
  return cloudNeedsYou(status) || sharing || visibleNotices(status?.notices ?? [], hidden).length > 0;
}

type CloudBoardRow = {
  asks: Record<string, { resolvedBy: string | null; chatId?: string }>;
  waitingNotes?: readonly { chatId?: string }[];
  upgrade?: boolean;
  own?: Record<string, string>;
  alone?: string[];
};

/** What of a row no chat of this Mac stands for: the rest is counted and shown on those chats. */
export function unownedCloudRow<R extends CloudBoardRow>(row: R): R {
  const own = row.own ?? {};
  if (Object.keys(own).length === 0) return row;
  return {
    ...row,
    upgrade: false,
    asks: Object.fromEntries(Object.entries(row.asks).filter(([, a]) => !own[a.chatId ?? ''])),
    waitingNotes: (row.waitingNotes ?? []).filter((n) => row.alone?.includes(n.chatId ?? '')),
  };
}

/** Open questions from work only in the cloud, notes its agents left for this Mac, and workspaces that need an update: each one needs this person, so the board is not empty while one waits. */
export function openCloudQuestions(rows: readonly CloudBoardRow[]): number {
  return rows.map(unownedCloudRow).reduce((n, r) => n + Object.values(r.asks).filter((a) => !a.resolvedBy).length + (r.waitingNotes?.length ?? 0) + (r.upgrade ? 1 : 0), 0);
}

/** The board's "Nothing needs you": no chat, review, connector or sign-in waits, the cloud section has nothing to show, and no cloud question is open. */
export function needsYouSettledEmpty(input: {
  reviewsReady: boolean;
  reviewsError: unknown;
  rows: number;
  reviews: number;
  connectorPending: number;
  mcpSignIns: number;
  /** Automations that failed too many runs in a row. */
  automations?: number;
  cloud: MacCloudStatus | null;
  cloudRows: readonly CloudBoardRow[];
  /** Notices dismissed on this Mac (useDismissedNotices). */
  dismissedNotices?: readonly string[];
}): boolean {
  const { reviewsReady, reviewsError, rows, reviews, connectorPending, mcpSignIns, automations = 0, cloud, cloudRows, dismissedNotices } = input;
  return reviewsReady && !reviewsError && rows === 0 && reviews === 0 && connectorPending === 0 && mcpSignIns === 0 && automations === 0 && !cloudHasRows(cloud, dismissedNotices) && openCloudQuestions(cloudRows) === 0;
}
