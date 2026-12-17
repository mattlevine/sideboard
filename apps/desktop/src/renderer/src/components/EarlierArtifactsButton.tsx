import { useEffect, useRef, useState } from 'react';
import { relativeAge } from '../lib/chat-preview-model';
import { earlierArtifactRows, EARLIER_PAGE, type ChatPaneEntry } from '../lib/right-pane-ledger';
import type { RightPaneContent } from '../lib/right-pane';
import { FloatingMenu } from './FloatingMenu';
import { tabKind } from './schema/RightColumnPane';

/**
 * Chat header menu of artifacts not in the side column: closed, or retired
 * after a day. Every one stays reachable: a filter past one page, and Show
 * more. Draws nothing when every artifact the chat presented is open.
 */
export function EarlierArtifactsButton({
  entries,
  onOpen,
}: {
  /** Newest first. */
  entries: readonly ChatPaneEntry[];
  onOpen: (pane: RightPaneContent) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [limit, setLimit] = useState(EARLIER_PAGE);
  const btnRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (open) return;
    setQuery('');
    setLimit(EARLIER_PAGE);
  }, [open]);
  if (!entries.length) return null;
  const now = Date.now();
  const { rows, more } = earlierArtifactRows(entries, query, limit);
  return (
    <>
      <button
        ref={btnRef}
        type="button"
        className={`toolbar-ghost-btn chat-earlier-btn${open ? ' active' : ''}`}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Earlier artifacts: closed, or not touched for a day"
        onClick={() => setOpen((v) => !v)}
      >
        Artifacts
      </button>
      <FloatingMenu
        open={open}
        onClose={() => setOpen(false)}
        anchorRef={btnRef}
        align="right"
        placement="down"
        minWidth={260}
        className="earlier-artifacts-menu"
      >
        <div className="menu-section">Earlier artifacts</div>
        {entries.length > EARLIER_PAGE ? (
          <input
            className="branch-picker-search earlier-artifacts-filter"
            placeholder="Filter by title"
            aria-label="Filter earlier artifacts"
            value={query}
            autoFocus
            onChange={(e) => {
              setQuery(e.target.value);
              setLimit(EARLIER_PAGE);
            }}
            onKeyDown={(e) => e.stopPropagation()}
          />
        ) : null}
        {rows.length === 0 ? <div className="branch-picker-empty">No artifact matches.</div> : null}
        <div className="earlier-artifacts-rows">
          {rows.map((entry) => (
            <button
              key={entry.key}
              type="button"
              title={entry.pane.title}
              onClick={() => {
                setOpen(false);
                onOpen(entry.pane);
              }}
            >
              <span className="right-column-tab-kind">{tabKind(entry.pane)}</span>
              <span className="earlier-artifacts-title">{entry.pane.title}</span>
              {entry.at ? (
                <span className="earlier-artifacts-age">
                  {relativeAge(new Date(entry.at).toISOString(), now)}
                </span>
              ) : null}
            </button>
          ))}
        </div>
        {more > 0 ? (
          <button
            type="button"
            className="earlier-artifacts-more"
            onClick={() => setLimit((n) => n + EARLIER_PAGE)}
          >
            Show {Math.min(more, EARLIER_PAGE)} more
          </button>
        ) : null}
      </FloatingMenu>
    </>
  );
}
