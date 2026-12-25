import { useState } from 'react';
import type { MacCloudStatus } from '@sideboard-ai/core';
import '../styles/connectors.css';

type Held = MacCloudStatus['queued'][number];

const WHY: Record<Held['why'], string> = {
  old: 'You wrote this more than a day ago, while this Mac was away.',
  unsure: 'Sideboard stopped while sending this. Check the chat before sending it again.',
};

/**
 * A message the person left from another device while this Mac was away, that
 * is not run unasked (docs/system/self-hosted-cloud.md §25.3, C10): older than
 * a day, or possibly sent already. Send hands it to its chat; Discard drops it.
 */
export function NeedsYouCloudQueued({ queued }: { queued: Held[] }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [messages, setMessages] = useState<Record<string, string>>({});
  if (queued.length === 0) return null;
  const decide = (id: string, send: boolean) => {
    setBusy(id);
    void window.sideboard
      .decideCloudQueued(id, send)
      .then((result) => {
        if (!result.ok) setMessages((prev) => ({ ...prev, [id]: result.message }));
      })
      .finally(() => setBusy(null));
  };
  return (
    <section className="needs-you-connectors cloud-asks" aria-label="Messages waiting for you">
      {queued.map((q) => (
        <div key={q.id} className="connector-request cloud-mcp-ask">
          <div className="connector-request-text">
            <div>
              <strong>Send this to “{q.title}”?</strong>
            </div>
            <code className="cloud-mcp-ask-args">{q.text}</code>
            <div className="settings-hint">
              {WHY[q.why]} Written {new Date(q.at).toLocaleString()}.
            </div>
            {messages[q.id] ? <div className="settings-hint">{messages[q.id]}</div> : null}
          </div>
          <div className="connector-request-actions">
            <button type="button" disabled={busy === q.id} onClick={() => decide(q.id, false)}>
              Discard
            </button>
            <button type="button" className="primary" disabled={busy === q.id} onClick={() => decide(q.id, true)}>
              {busy === q.id ? 'Sending…' : 'Send'}
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
