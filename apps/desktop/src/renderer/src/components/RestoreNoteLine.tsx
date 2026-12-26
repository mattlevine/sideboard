import { MarkdownMessage } from './MarkdownMessage';

/**
 * What a restore did (`origin: 'restore'`), in the transcript: a system line,
 * not the agent's reply. The file names are the branch's; no agent is sent them.
 */
export function RestoreNoteLine({ text }: { text: string }) {
  return (
    <div className="peer-note-line" role="note">
      <span className="peer-note-kicker">Restore</span>
      <div className="peer-note-text expanded" data-chat-text="">
        <MarkdownMessage className="md peer-note-md" text={text.replace(/^\[restore\] /, '')} expandImages={false} />
      </div>
    </div>
  );
}
