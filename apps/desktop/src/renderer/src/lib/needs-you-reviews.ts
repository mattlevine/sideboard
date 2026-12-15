/**
 * Pull requests waiting on your review, shared by the sidebar's Needs you count
 * and the Needs you view. One poll runs while either is mounted, so the count
 * stays right while the Board is closed.
 */
import { useMemo, useSyncExternalStore } from 'react';
import { cloudNeedsYou, useCloudStatus } from './cloud-status';
import type { Thread } from '@sideboard-ai/core';
import { listNeedsYouChats, type NeedsYouReviewSnapshot } from './home-board';
import { useConnectorPending } from './connector-status';
import { useMcpSignInsNeeded } from './mcp-servers-status';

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

/** Rows above the Needs you inbox: assistant sign-ins and MCP server Reconnects. */
export function useNeedsYouSignInCount(): number {
  return useConnectorPending().length + useMcpSignInsNeeded().length + (cloudNeedsYou(useCloudStatus()) ? 1 : 0);
}

/** Chats waiting on you, pull requests waiting on your review, and the sign-in rows — the sidebar badge. */
const NO_ARCHIVED: Thread[] = [];

export function useNeedsYouCount(threads: Thread[], archived: Thread[] = NO_ARCHIVED): number {
  const reviews = useNeedsYouReviews();
  const signIns = useNeedsYouSignInCount();
  const chats = useMemo(() => listNeedsYouChats(threads, archived).length, [threads, archived]);
  return chats + reviews.prs.length + signIns;
}
