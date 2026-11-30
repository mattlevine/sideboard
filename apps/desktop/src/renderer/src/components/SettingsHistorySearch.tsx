import { useEffect, useMemo, useState } from 'react';
import type { Thread } from '@sideboard-ai/core';
import { threadDisplayLabel, workspaceNameLabel } from '@sideboard/worktree-labels';

/** Slim History search hit from main (snippet only — no transcript body). */
type HistorySearchHit = {
  id: string;
  title: string;
  snippet: string;
  updatedAt: string;
};

type HistoryRow = { thread: Thread; snippet: string | null };

type Props = {
  archived: Thread[];
  onOpenArchived?: (id: string) => void;
  onRestoreArchived?: (id: string) => void;
  onPurgeArchived?: (id: string) => void;
  onError?: (message: string) => void;
};

const SEARCH_DEBOUNCE_MS = 250;

/**
 * Settings → History search field + archived list. Empty query keeps the slim
 * metadata list; non-empty runs host-side full-text (snippet only).
 */
export function SettingsHistorySearch({
  archived,
  onOpenArchived,
  onRestoreArchived,
  onPurgeArchived,
  onError,
}: Props) {
  const [historyQuery, setHistoryQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [historySearchHits, setHistorySearchHits] = useState<{
    query: string;
    hits: HistorySearchHit[];
  } | null>(null);
  const [historySearchBusy, setHistorySearchBusy] = useState(false);
  const archivedById = useMemo(() => new Map(archived.map((t) => [t.id, t])), [archived]);
  const sortedArchived = useMemo(
    () => [...archived].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    [archived],
  );

  useEffect(() => {
    const handle = window.setTimeout(() => {
      setDebouncedQuery(historyQuery.trim());
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(handle);
  }, [historyQuery]);

  useEffect(() => {
    const q = debouncedQuery;
    if (!q) {
      setHistorySearchHits(null);
      setHistorySearchBusy(false);
      return;
    }
    let cancelled = false;
    setHistorySearchBusy(true);
    void window.sideboard
      .searchHistoryChats(q)
      .then((view) => {
        if (cancelled) return;
        setHistorySearchHits({ query: q, hits: view.hits });
        setHistorySearchBusy(false);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setHistorySearchHits({ query: q, hits: [] });
        setHistorySearchBusy(false);
        onError?.(err instanceof Error ? err.message : String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [debouncedQuery, onError]);

  const activeQuery = historyQuery.trim();
  const hitsForQuery =
    historySearchHits &&
    historySearchHits.query === debouncedQuery &&
    debouncedQuery === activeQuery
      ? historySearchHits.hits
      : null;

  const historyRows: HistoryRow[] = useMemo(() => {
    if (!activeQuery) {
      return sortedArchived.map((thread) => ({ thread, snippet: null }));
    }
    // While the query is in flight or stale, show nothing rather than prior hits.
    const hits = hitsForQuery ?? [];
    const rows: HistoryRow[] = [];
    for (const hit of hits) {
      const thread = archivedById.get(hit.id);
      if (!thread) continue;
      rows.push({ thread, snippet: hit.snippet });
    }
    return rows;
  }, [activeQuery, archivedById, hitsForQuery, sortedArchived]);

  const searching = Boolean(activeQuery) && (historySearchBusy || hitsForQuery == null);

  return (
    <div className="settings-section settings-section-card">
      <label className="settings-section-title" htmlFor="history-search">
        Search history
      </label>
      <input
        id="history-search"
        className="settings-history-search"
        type="search"
        placeholder="Search titles and messages in archived chats…"
        value={historyQuery}
        onChange={(e) => setHistoryQuery(e.target.value)}
        spellCheck={false}
        autoFocus
      />
      <div className="settings-history-list" role="list">
        {historyRows.length === 0 ? (
          <div className="settings-empty">
            {archived.length === 0
              ? 'No archived chats yet.'
              : searching
                ? 'Searching archived chats…'
                : 'No archived chats match that search.'}
          </div>
        ) : (
          historyRows.map(({ thread: t, snippet }) => {
            const repo = t.repoPath.split('/').filter(Boolean).pop() ?? t.repoPath;
            const workspace = workspaceNameLabel(t);
            return (
              <div key={t.id} className="settings-history-row" role="listitem">
                <button
                  type="button"
                  className="settings-history-open"
                  onClick={() => onOpenArchived?.(t.id)}
                  title="Open archived chat"
                >
                  <span className="settings-history-heading">
                    <span className="settings-history-title">{threadDisplayLabel(t)}</span>
                    {workspace ? (
                      <span className="settings-history-workspace" title={workspace}>
                        {workspace}
                      </span>
                    ) : null}
                  </span>
                  {snippet ? (
                    <span
                      className="settings-history-meta"
                      title={snippet}
                      style={{
                        whiteSpace: 'normal',
                        display: '-webkit-box',
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: 'vertical',
                        overflow: 'hidden',
                      }}
                    >
                      {snippet}
                    </span>
                  ) : (
                    <span className="settings-history-meta">
                      {repo} · {t.agent} · archived
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="settings-history-restore"
                  onClick={() => onRestoreArchived?.(t.id)}
                >
                  Restore
                </button>
                <button
                  type="button"
                  className="settings-history-delete"
                  onClick={() => {
                    const label = threadDisplayLabel(t);
                    if (
                      !window.confirm(
                        `Delete “${label}” from History? The transcript is removed. The git branch is kept.`,
                      )
                    ) {
                      return;
                    }
                    onPurgeArchived?.(t.id);
                  }}
                >
                  Delete
                </button>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}
