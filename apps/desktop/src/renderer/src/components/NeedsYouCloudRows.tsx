import { useCallback, useEffect, useState } from 'react';
import type { CloudRow, MacCloudStatus } from '@sideboard-ai/core';
import '../styles/connectors.css';

type Row = CloudRow & { answered: Record<string, string> };

/**
 * Cloud workspaces on the board, from the cloud host's journal
 * (docs/system/self-hosted-cloud.md §18.1–18.3). Each row shows its state;
 * an open question can be answered here, and one another device answered
 * says so ("Answered on your phone at 10:42"). Only with an approved cloud host.
 */
/** The rows, polled every 5 s; the list owns them so its empty check counts open cloud questions. */
export function useCloudRows(status: MacCloudStatus | null): { rows: Row[]; refresh: () => void } {
  const [rows, setRows] = useState<Row[]>([]);
  const refresh = useCallback(() => void window.sideboard.listCloudRows?.().then(setRows), []);
  useEffect(refresh, [refresh, status]);
  useEffect(() => {
    const t = setInterval(refresh, 5000);
    return () => clearInterval(t);
  }, [refresh]);
  return { rows, refresh };
}

export function NeedsYouCloudRows({ status, rows, refresh }: { status: MacCloudStatus | null; rows: Row[]; refresh: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  if (!status || status.view.kind !== 'none' || rows.length === 0) return null;
  const answer = (r: Row, chatId: string, askId: string, choice: string) => {
    setBusy(askId);
    void window.sideboard
      .answerCloudAsk(r.workspaceId, chatId, askId, choice)
      .then((res) => setNote(res.ok ? null : res.reason === 'already answered' ? 'Already answered on another device.' : (res.reason ?? 'Not answered')))
      .finally(() => {
        setBusy(null);
        refresh();
      });
  };
  return (
    <section className="needs-you-connectors" aria-label="Cloud workspaces">
      {rows.map((r) => {
        const chats = Object.values(r.chats);
        const running = chats.filter((c) => c.turn?.state === 'running').length;
        const open = Object.values(r.asks).filter((a) => !a.resolvedBy);
        return (
          <div key={r.workspaceId} className="connector-request">
            <div className="connector-request-text">
              <div>
                <strong>{r.title || r.workspaceId}</strong>
                <span className="settings-hint">
                  {' '}
                  · Cloud{r.lifecycle === 'archiving' ? ' · keeping a copy before archive' : running ? ` · ${running} running` : r.machine ? ` · ${r.machine}` : ''}
                  {r.outOfDate ? ' · updating' : ''}
                </span>
              </div>
              {open.map((a) => (
                <div key={a.askId} className="cloud-ask">
                  <div className="settings-hint">{a.header}</div>
                  <div className="connector-request-actions">
                    {(a.options.length ? a.options : ['OK']).map((o) => (
                      <button key={o} type="button" disabled={busy !== null} onClick={() => answer(r, a.chatId, a.askId, o)}>
                        {o}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
              {Object.values(r.answered).map((text) => (
                <div key={text} className="settings-hint">
                  {text}
                </div>
              ))}
            </div>
          </div>
        );
      })}
      {note ? <div className="settings-hint">{note}</div> : null}
    </section>
  );
}
