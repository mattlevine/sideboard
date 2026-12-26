import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  answerExternalLink,
  externalLinkParts,
  mailRecipients,
  usePendingExternalLink,
  type ExternalLinkAsk,
} from '../lib/external-link-confirm';

/**
 * Open is disabled until this long has passed with no click or key press, so one
 * already on its way, or one of a rapid series, cannot accept.
 */
export const OPEN_ARM_MS = 600;

/** Mount once. Shows the link an artifact or MCP app card asked to open. */
export function ExternalLinkDialog() {
  const ask = usePendingExternalLink();
  return ask ? createPortal(<LinkConfirm key={ask.id} ask={ask} />, document.body) : null;
}

function LinkConfirm({ ask }: { ask: ExternalLinkAsk }) {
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
      }, OPEN_ARM_MS);
    };
    wait();
    const onKey = (event: KeyboardEvent) => {
      wait();
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      answerExternalLink(ask.id, false);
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

  const { before, host, after } = externalLinkParts(ask.url);
  const mail = before === 'mailto:';
  return (
    <div className="modal-backdrop external-link-backdrop" onClick={() => answerExternalLink(ask.id, false)}>
      <div
        className="modal confirm-modal external-link-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby="external-link-title"
        onClick={(e) => e.stopPropagation()}
      >
        <h3 id="external-link-title">Open this link?</h3>
        <p className="external-link-from">{ask.from} wants to open a link.</p>
        <p className="external-link-host">
          {mail ? (
            <MailTo href={ask.url} />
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
        <div className="row" style={{ justifyContent: 'flex-end', marginBottom: 0 }}>
          <button ref={cancelRef} type="button" onClick={() => answerExternalLink(ask.id, false)}>
            Cancel
          </button>
          <button type="button" className="primary" disabled={!armed} onClick={() => answerExternalLink(ask.id, true)}>
            Open
          </button>
        </div>
      </div>
    </div>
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
