import type { PeerNote } from '@sideboard-ai/core';
import type { ChatPreviewApi } from '../lib/chat-preview-context';

function clock(ts: string): string {
  const d = new Date(ts);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

/**
 * A peer note (`note_orchestrator`) in the recipient's transcript: a small
 * system line, not a message. It did not start a turn; the agent reads it in
 * its next turn reminder.
 */
export function PeerNoteLine({
  note,
  preview,
  onOpenThread,
}: {
  note: PeerNote;
  preview: ChatPreviewApi;
  onOpenThread?: (ref: string) => void;
}) {
  const title = note.fromTitle?.trim() || 'Untitled';
  const from = /\borchestrator$/i.test(title) ? title : `${title} orchestrator`;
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
      <span className="peer-note-text">{note.text}</span>
      <span className="peer-note-meta">
        {clock(note.ts)}
        {' · '}
        {note.deliveredAt ? 'read on its next turn' : 'waiting for the next turn'}
      </span>
    </div>
  );
}
