import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  answerExternalLink,
  externalLinkParts,
  usePendingExternalLink,
  type ExternalLinkAsk,
} from '../lib/external-link-confirm';

/** Open starts disabled, so a click or key press already on its way cannot accept. */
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
    const timer = window.setTimeout(() => setArmed(true), OPEN_ARM_MS);
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      answerExternalLink(ask.id, false);
    };
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.clearTimeout(timer);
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
          {mail ? 'Email to ' : 'Goes to '}
          <strong>{host || 'the address in the link'}</strong>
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
