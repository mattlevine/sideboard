/**
 * Pull requests waiting on your review, shared by the sidebar's Needs you count
 * and the Needs you view. One poll runs while either is mounted, so the count
 * stays right while the Board is closed.
 */
import { useMemo, useSyncExternalStore } from 'react';
import { cloudNeedsYou, openCloudQuestions, useCloudRowList, useCloudStatus } from './cloud-status';
import type { Thread } from '@sideboard-ai/core';
import {
  listNeedsYouChats,
  needsYouReviewChatId,
  needsYouReviewRows,
  type NeedsYouReviewPr,
  type NeedsYouReviewSnapshot,
  type PrLabel,
} from './home-board';
import { useConnectorPending } from './connector-status';
import { useMcpSignInsNeeded } from './mcp-servers-status';
import { useFailingAutomations } from './schedules-status';
import { useCloudKeyWarnings } from './cloud-key-warnings';

const POLL_MS = 60_000;

let snapshot: NeedsYouReviewSnapshot = { prs: [], ready: false };
const listeners = new Set<() => void>();
let request = 0;
let timer: number | null = null;

function publish(next: NeedsYouReviewSnapshot): void {
  snapshot = next;
  for (const listener of listeners) listener();
}

/** `refresh` forces a new `gh` list; a plain read reuses the main process's 60s inbox. */
export function pullNeedsYouReviews(refresh = false): void {
  const id = ++request;
  void window.sideboard
    .needsYouReviewPrs(refresh ? { refresh: true } : undefined)
    .then((snap) => {
      if (id !== request) return;
      publish({
        prs: snap.prs ?? [],
        ready: snap.ready === true,
        ...(snap.error ? { error: snap.error } : {}),
      });
    })
    .catch((err: unknown) => {
      if (id !== request) return;
      publish({
        prs: snapshot.prs,
        ready: true,
        error: err instanceof Error ? err.message : "Couldn't load pull requests waiting on your review.",
      });
    });
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    pullNeedsYouReviews(false);
    timer = window.setInterval(() => pullNeedsYouReviews(false), POLL_MS);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0) return;
    if (timer != null) window.clearInterval(timer);
    timer = null;
    request += 1;
  };
}

export function useNeedsYouReviews(): NeedsYouReviewSnapshot {
  return useSyncExternalStore(subscribe, () => snapshot);
}

/** Rows above the Needs you inbox: assistant sign-ins, MCP server Reconnects, automations that keep failing, and cloud asks. */
export function useNeedsYouSignInCount(): number {
  const cloud = useCloudStatus();
  const cloudRows = useCloudRowList();
  // Cloud questions are listed once the host is approved (NeedsYouCloudRows).
  const cloudAsks = cloud?.view.kind === 'none' ? openCloudQuestions(cloudRows) : 0;
  return useConnectorPending().length + useMcpSignInsNeeded().length + useFailingAutomations().length + useCloudKeyWarnings().length + (cloudNeedsYou(cloud) ? 1 : 0) + cloudAsks;
}

/** Chats waiting on you, pull requests waiting on your review, and the sign-in rows — the sidebar badge. */
const NO_ARCHIVED: Thread[] = [];

/** A Ready for review row: the snapshot's PR, its live chat, and its shared label. */
export type NeedsYouReviewItem = NeedsYouReviewPr & { label: PrLabel };

/**
 * The Ready for review rows, by label precedence (`needsYouReviewRows`): a PR
 * whose chat is already a Needs you row, or whose CI is failing, is not listed
 * again. The list, the Board's count and the sidebar badge all use this.
 */
export function needsYouReviewItems(
  prs: NeedsYouReviewPr[],
  threads: Thread[],
  chatRowIds: ReadonlySet<string>,
): NeedsYouReviewItem[] {
  const withChat = prs.map((pr) => ({ ...pr, chatId: needsYouReviewChatId(pr, threads) }));
  return needsYouReviewRows(withChat, threads, chatRowIds);
}

export function useNeedsYouCount(threads: Thread[], archived: Thread[] = NO_ARCHIVED): number {
  const reviews = useNeedsYouReviews();
  const signIns = useNeedsYouSignInCount();
  const count = useMemo(() => {
    const chats = listNeedsYouChats(threads, archived);
    return chats.length + needsYouReviewItems(reviews.prs, threads, new Set(chats.map((row) => row.thread.id))).length;
  }, [threads, archived, reviews.prs]);
  return count + signIns;
}
