import { useLayoutEffect, useRef, useState } from 'react';
import type { PeerNote } from '@sideboard-ai/core';
import type { ChatPreviewApi } from '../lib/chat-preview-context';
import type { FilePathLink } from '../lib/file-path-link';
import { MarkdownMessage } from './MarkdownMessage';
import { userTextToMarkdown } from './user-message-text';

function clock(ts: string): string {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/**
 * A peer note (`note_orchestrator`) in the recipient's transcript: a small
 * system line, not a message. It did not start a turn; the agent reads it in
 * its next turn reminder. The body is markdown, clamped to about three lines
 * with Show more / Show less when it runs longer.
 */
export function PeerNoteLine({
  note,
  preview,
  onOpenThread,
  onArtifactLinkClick,
  onFileReferenceClick,
  knownFilePaths,
  worktreePath,
  threadId,
}: {
  note: PeerNote;
  preview: ChatPreviewApi;
  onOpenThread?: (ref: string) => void;
  onArtifactLinkClick?: (ref: string) => void;
  onFileReferenceClick?: (link: FilePathLink) => void;
  knownFilePaths?: string[];
  worktreePath?: string;
  threadId?: string;
}) {
  const title = note.fromTitle?.trim() || 'Untitled';
  const from = /\borchestrator$/i.test(title) ? title : `${title} orchestrator`;
  const bodyRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(false);

  useLayoutEffect(() => {
    const el = bodyRef.current;
    // Expanded, the body has no clamp to overflow; keep the toggle so it can collapse.
    if (!el || expanded) return;
    const measure = () => setOverflows(el.scrollHeight > el.clientHeight + 1);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [note.text, expanded]);

  const clamped = overflows && !expanded;
  return (
    <div className="peer-note-line" role="note" data-peer-note-id={note.id}>
      <span className="peer-note-kicker">Note from</span>{' '}
      <button
        type="button"
        className="peer-note-from"
        {...preview.trigger(note.fromId, { prefer: 'below' })}
        onClick={() => onOpenThread?.(note.fromId)}
      >
        {from}
      </button>
      <div
        ref={bodyRef}
        className={`peer-note-text${expanded ? ' expanded' : ''}${clamped ? ' clamped' : ''}`}
        data-chat-text=""
      >
        <MarkdownMessage
          className="md peer-note-md"
          text={userTextToMarkdown(note.text)}
          knownFilePaths={knownFilePaths}
          worktreePath={worktreePath}
          threadId={threadId}
          onFileReferenceClick={onFileReferenceClick}
          onThreadLinkClick={onOpenThread}
          onArtifactLinkClick={onArtifactLinkClick}
          expandImages={false}
        />
      </div>
      {overflows && (
        <button
          type="button"
          className="peer-note-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? 'Show less' : 'Show more'}
        </button>
      )}
      <span className="peer-note-meta">
        {clock(note.ts)}
        {' · '}
        {note.deliveredAt ? 'read on its next turn' : 'waiting for the next turn'}
      </span>
    </div>
  );
}
