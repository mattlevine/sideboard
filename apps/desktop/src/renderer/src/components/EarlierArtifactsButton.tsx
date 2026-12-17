import { useRef, useState } from 'react';
import { relativeAge } from '../lib/chat-preview-model';
import type { ChatPaneEntry } from '../lib/right-pane-ledger';
import type { RightPaneContent } from '../lib/right-pane';
import { FloatingMenu } from './FloatingMenu';
import { tabKind } from './schema/RightColumnPane';

/** Rows past this are still reachable from their message in the transcript. */
const MAX_ROWS = 60;

/**
 * Chat header menu of artifacts not in the side column: closed, or retired
 * after a day. Draws nothing when every artifact the chat presented is open.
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
  const btnRef = useRef<HTMLButtonElement>(null);
  if (!entries.length) return null;
  const now = Date.now();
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
        maxMenuHeight={420}
        className="earlier-artifacts-menu"
      >
        <div className="menu-section">Earlier artifacts</div>
        {entries.slice(0, MAX_ROWS).map((entry) => (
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
      </FloatingMenu>
    </>
  );
}
