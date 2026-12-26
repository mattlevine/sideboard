import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ARM_MS, externalLinkParts, type FrameAsk } from '@sideboard/mcp-ui';
import { answerFrameAsk, mailRecipients, usePendingFrameAsk } from '../lib/frame-confirm';

/**
 * Mount once. Shows what an artifact or MCP app card asked for: a link to open,
 * a chat message to send, or context for the next turn.
 */
export function FrameConfirmDialog() {
  const ask = usePendingFrameAsk();
  return ask ? createPortal(<Confirm key={ask.id} ask={ask} />, document.body) : null;
}

/**
 * The accept button is disabled until `ARM_MS` pass with no click or key press,
 * so one already on its way, or one of a rapid series, cannot accept.
 */
function Confirm({ ask }: { ask: FrameAsk }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [armed, setArmed] = useState(false);

  useEffect(() => {
    // Cancel takes the focus, also back from a frame: Enter and Space refuse.
    cancelRef.current?.focus();
    let live = false;
    let timer = 0;
    const wait = () => {
      if (live) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        live = true;
        setArmed(true);
      }, ARM_MS);
    };
    wait();
    const onKey = (event: KeyboardEvent) => {
      wait();
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      answerFrameAsk(ask.id, false);
    };
    window.addEventListener('keydown', onKey, true);
    // A disabled button gets no click, but its press is still seen here.
    window.addEventListener('pointerdown', wait, true);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('pointerdown', wait, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [ask.id]);

  const words = {
    link: { title: 'Open this link?', wants: 'wants to open a link.', accept: 'Open' },
    message: { title: 'Send this message?', wants: 'wants to send this to the chat, as you.', accept: 'Send' },
    context: { title: 'Add this context?', wants: 'offers this. The agent reads it with the next turn.', accept: 'Add' },
  }[ask.kind];
  return (
    <div className="modal-backdrop external-link-backdrop" onClick={() => answerFrameAsk(ask.id, false)}>
      <div
        className="modal confirm-modal external-link-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="frame-confirm-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="frame-confirm-title">{words.title}</h3>
        <p className="external-link-from">
          {ask.from} {words.wants}
        </p>
        {ask.kind === 'link' ? <LinkBody url={ask.url} /> : <MessageBody text={ask.text} />}
        <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 0 }}>
          <button ref={cancelRef} type="button" onClick={() => answerFrameAsk(ask.id, false)}>
            Cancel
          </button>
          <button type="button" className="primary" disabled={!armed} onClick={() => answerFrameAsk(ask.id, true)}>
            {words.accept}
          </button>
        </div>
      </div>
    </div>
  );
}

function LinkBody({ url }: { url: string }): ReactNode {
  const { before, host, after } = externalLinkParts(url);
  return (
    <>
      <p className="external-link-host">
        {before === 'mailto:' ? (
          <MailTo href={url} />
        ) : (
          <>
            Goes to <strong>{host}</strong>
          </>
        )}
      </p>
      <div className="external-link-url">
        {before}
        <strong>{host}</strong>
        {after}
      </div>
    </>
  );
}

function MessageBody({ text }: { text: string }) {
  return (
    <>
      <div className="frame-confirm-message">{text}</div>
      {/* macOS hides scrollbars, so say there is more. */}
      {text.length > 400 || text.split('\n').length > 8 ? (
        <p className="external-link-from">{text.length} characters. Scroll to read all of it.</p>
      ) : null}
    </>
  );
}

/** Every recipient, not just those before the `?`. */
function MailTo({ href }: { href: string }) {
  const found = mailRecipients(href);
  const groups = (['to', 'cc', 'bcc'] as const).filter((field) => found[field].length);
  const count = groups.reduce((sum, field) => sum + found[field].length, 0);
  if (!count) return <>Email with no recipient yet</>;
  return (
    <>
      {count > 1 ? `Email to ${count} recipients: ` : 'Email '}
      {groups.map((field, i) => (
        <span key={field}>
          {i ? ' · ' : ''}
          {field} <strong>{found[field].join(', ')}</strong>
        </span>
      ))}
    </>
  );
}
