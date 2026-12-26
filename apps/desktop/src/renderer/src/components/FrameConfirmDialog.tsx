import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { ARM_MS, externalLinkParts, type FrameAsk } from '@sideboard/mcp-ui';
import { answerFrameAsk, mailRecipients, usePendingFrameAsk } from '../lib/frame-confirm';

/**
 * Mount once. Shows what an artifact or MCP app card asked for: a link to open,
 * or a chat message to send.
 */
export function FrameConfirmDialog() {
  const ask = usePendingFrameAsk();
  return ask ? createPortal(<Confirm key={ask.id} ask={ask} />, document.body) : null;
}

/**
 * The accept button is disabled until `ARM_MS` pass with no click or key press,
 * so one already on its way, or one of a rapid series, cannot accept. A message
 * also has to have had its end on screen.
 */
function Confirm({ ask }: { ask: FrameAsk }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  const [armed, setArmed] = useState(false);
  const [seenEnd, setSeenEnd] = useState(ask.kind !== 'message');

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

  const link = ask.kind === 'link';
  return (
    <div className="modal-backdrop external-link-backdrop" onClick={() => answerFrameAsk(ask.id, false)}>
      <div
        className="modal confirm-modal external-link-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="frame-confirm-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="frame-confirm-title">{link ? 'Open this link?' : 'Send this message?'}</h3>
        <p className="external-link-from">
          {ask.from} {link ? 'wants to open a link.' : 'wants to send this to the chat, as you.'}
        </p>
        {ask.kind === 'link' ? <LinkBody url={ask.url} /> : <MessageBody text={ask.text} onEnd={() => setSeenEnd(true)} />}
        <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 0 }}>
          <button ref={cancelRef} type="button" onClick={() => answerFrameAsk(ask.id, false)}>
            Cancel
          </button>
          <button type="button" className="primary" disabled={!armed || !seenEnd} onClick={() => answerFrameAsk(ask.id, true)}>
            {link ? 'Open' : 'Send'}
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

/** Calls `onEnd` once the message's last line has been on screen. */
function MessageBody({ text, onEnd }: { text: string; onEnd: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);

  useEffect(() => {
    const check = () => {
      const el = box.current;
      if (!el) return;
      const hidden = el.scrollHeight - el.clientHeight;
      if (hidden > 2) setLong(true);
      // In a very short window the dialog scrolls too.
      const dialog = el.closest('.modal')?.getBoundingClientRect().bottom ?? window.innerHeight;
      const edge = Math.min(window.innerHeight, dialog);
      if (hidden - el.scrollTop <= 2 && el.getBoundingClientRect().bottom <= edge + 1) onEnd();
    };
    check();
    window.addEventListener('scroll', check, true);
    window.addEventListener('resize', check);
    return () => {
      window.removeEventListener('scroll', check, true);
      window.removeEventListener('resize', check);
    };
  }, []);

  return (
    <>
      <div ref={box} className="frame-confirm-message" tabIndex={0}>
        {text}
      </div>
      {/* macOS hides scrollbars, so say there is more. */}
      {long ? (
        <p className="external-link-from">{text.length} characters. Scroll to the end to send it.</p>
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
