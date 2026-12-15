import { useState } from 'react';
import type { CloudMcpAsk } from '@sideboard-ai/core';
import '../styles/connectors.css';

/**
 * A cloud workspace's destructive MCP call waiting for this person
 * (docs/system/self-hosted-cloud.md §2.6, S3): "Allow `<tool>` on
 * `<server>`?", the arguments summarized, and which workspace asked. Allow
 * and Deny are signed with this Mac's cloud key over the exact call
 * (`answerCloudMcpAsk` → `answerCard`); nothing else approves it. A held call
 * waits 10 minutes, then fails.
 */
export function NeedsYouCloudAsks({ asks }: { asks: CloudMcpAsk[] }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [messages, setMessages] = useState<Record<string, string>>({});
  if (asks.length === 0) return null;
  const answer = (askId: string, decision: 'allow' | 'deny') => {
    setBusy(askId);
    void window.sideboard
      .answerCloudMcpAsk(askId, decision)
      .then((result) => {
        if (!result.ok) setMessages((prev) => ({ ...prev, [askId]: result.message }));
      })
      .finally(() => setBusy(null));
  };
  return (
    // Bounded and scrolling: many asks never push the inbox (or each other's Allow and Deny) off-screen.
    <section className="needs-you-connectors cloud-asks" aria-label="Cloud tool calls waiting for you">
      {asks.map((ask) => (
        <div key={ask.askId} className="connector-request cloud-mcp-ask">
          <div className="connector-request-text">
            <div>
              <strong>{ask.title}</strong>
            </div>
            {ask.detail ? <code className="cloud-mcp-ask-args">{ask.detail}</code> : null}
            <div className="settings-hint">
              Cloud workspace <span className="connector-code">{ask.workspace}</span> · server{' '}
              <span className="connector-code">{ask.server}</span> · tool <span className="connector-code">{ask.tool}</span>
            </div>
            {messages[ask.askId] ? <div className="settings-hint">{messages[ask.askId]}</div> : null}
          </div>
          <div className="connector-request-actions">
            <button type="button" disabled={busy === ask.askId} onClick={() => answer(ask.askId, 'deny')}>
              Deny
            </button>
            <button type="button" className="primary" disabled={busy === ask.askId} onClick={() => answer(ask.askId, 'allow')}>
              {busy === ask.askId ? 'Sending…' : 'Allow'}
            </button>
          </div>
        </div>
      ))}
    </section>
  );
}
