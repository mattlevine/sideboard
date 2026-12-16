import { useEffect, useMemo, useState } from 'react';
import type { Thread } from '@sideboard-ai/core';
import {
  connectedOrchestrator,
  MAX_ORCHESTRATOR_ANCESTOR_HOPS,
} from '@sideboard/orchestrator-ancestor';
import { useChatPreview } from '../lib/chat-preview-context';
import { chatAttentionView } from '../lib/attention-view';
import { ThreadStatusIcon } from './ThreadStatusIcon';
import { isOrchestratorThread } from '../lib/global-workspace';

/**
 * On a child agent: jump back to the main orchestration session (Orca-style).
 */
export function ConnectedOrchestratorBar({
  thread,
  threads,
  archived,
  onOpen,
}: {
  thread: Thread;
  threads: Thread[];
  archived: Thread[];
  onOpen: (id: string) => void;
}) {
  const inMemory = useMemo(() => {
    const byId = new Map<string, Thread>();
    for (const row of threads) byId.set(row.id, row);
    for (const row of archived) if (!byId.has(row.id)) byId.set(row.id, row);
    return connectedOrchestrator(thread, (id) => byId.get(id) ?? null);
  }, [thread, threads, archived]);

  const [fetched, setFetched] = useState<Thread | null>(null);
  const preview = useChatPreview();

  useEffect(() => {
    setFetched(null);
    if (inMemory || isOrchestratorThread(thread) || !thread.parentThreadId?.trim()) return;
    let cancelled = false;
    const byId = new Map<string, Thread>();
    for (const row of threads) byId.set(row.id, row);
    for (const row of archived) if (!byId.has(row.id)) byId.set(row.id, row);
    // Pull missing ancestors (and that orchestrator's quota continuations)
    // into the map, then resolve once with the same walk core uses for wakes.
    const load = async (id: string): Promise<Thread | null> => {
      const hit = byId.get(id);
      if (hit) return hit;
      const row = await window.sideboard.getThreadSlim(id).catch(() => null);
      if (row) byId.set(row.id, row);
      return row;
    };
    void (async () => {
      let currentId: string | null = thread.parentThreadId;
      const seen = new Set<string>([thread.id]);
      for (
        let hop = 0;
        hop < MAX_ORCHESTRATOR_ANCESTOR_HOPS && currentId && !seen.has(currentId);
        hop++
      ) {
        seen.add(currentId);
        const row = await load(currentId);
        if (!row || cancelled) return;
        if (isOrchestratorThread(row)) {
          for (const id of row.quotaContinuationIds ?? []) await load(id);
          break;
        }
        currentId = row.parentThreadId;
      }
      if (cancelled) return;
      setFetched(connectedOrchestrator(thread, (id) => byId.get(id) ?? null));
    })();
    return () => {
      cancelled = true;
    };
  }, [inMemory, thread, threads, archived]);

  const parent = inMemory ?? fetched;
  if (!parent) return null;
  const title = parent.title?.trim() || 'Orchestration';
  const archivedParent = parent.status === 'archived';
  return (
    <div className="child-list is-compact">
      <span className="thread-meta">Main agent</span>
      <button
        type="button"
        className="child-chip"
        aria-label={archivedParent ? `${title} (archived)` : `Back to ${title}`}
        {...preview.trigger(parent.id)}
        onClick={() => onOpen(parent.id)}
      >
        <ThreadStatusIcon state={chatAttentionView(parent)} />
        <span className="child-chip-title">Back to {title}</span>
        {archivedParent ? <span className="thread-meta">archived</span> : null}
      </button>
    </div>
  );
}
