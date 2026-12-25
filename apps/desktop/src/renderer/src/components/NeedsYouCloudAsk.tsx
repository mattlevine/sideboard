import { useState } from 'react';
import type { CloudRow, TurnAnswer } from '@sideboard-ai/core';
import { MarkdownMessage } from './MarkdownMessage';
import { NeedsYouAsk } from './NeedsYouAsk';

/**
 * One open ask of a cloud chat on the Needs you list: its questions, its
 * permission prompt or its plan (docs/system/self-hosted-cloud.md §26.1, F2).
 * What is shown here is what this Mac signs.
 */
export function NeedsYouCloudAsk({
  ask,
  busy,
  onAnswer,
}: {
  ask: CloudRow['asks'][string];
  busy: boolean;
  onAnswer: (answer: string | TurnAnswer) => void;
}) {
  const content = ask.content;
  const [change, setChange] = useState('');
  if (content?.kind === 'question') {
    const [only] = content.questions;
    return (
      <div className="cloud-ask">
        {content.questions.length === 1 ? <MarkdownMessage className="md ask-md" text={only!.question} /> : null}
        <NeedsYouAsk questions={content.questions} busy={busy} onValues={(values) => onAnswer({ decision: 'allow', values })} />
      </div>
    );
  }
  return (
    <div className="cloud-ask">
      <div className="settings-hint">{ask.header}</div>
      {content?.kind === 'permission' ? (
        <>
          <pre className="cloud-ask-detail">{content.detail}</pre>
          {content.cut ? <div className="settings-hint">Not all of it is shown.</div> : null}
        </>
      ) : null}
      {content?.kind === 'plan' ? (
        <>
          <div className="cloud-ask-plan">
            <MarkdownMessage className="md ask-md" text={content.plan} />
          </div>
          <input
            className="needs-you-note"
            value={change}
            disabled={busy}
            placeholder="What to change (optional)"
            aria-label="What to change in this plan"
            onChange={(e) => setChange(e.target.value)}
          />
        </>
      ) : null}
      <div className="connector-request-actions">
        {(ask.options.length ? ask.options : ['OK']).map((option) => (
          <button
            key={option}
            type="button"
            disabled={busy}
            onClick={() =>
              onAnswer(content?.kind === 'plan' && option === 'Keep planning' && change.trim() ? { decision: 'deny', note: change.trim() } : option)
            }
          >
            {option}
          </button>
        ))}
      </div>
    </div>
  );
}
