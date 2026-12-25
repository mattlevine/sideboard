import { useEffect, useState } from 'react';
import type { CloudRow, MacCloudStatus, TurnAnswer } from '@sideboard-ai/core';
import type { CloudDoc } from '@sideboard/cloud-docs';
import { CloudDocModal } from './CloudDocModal';
import { useCloudRowList, refreshCloudRows } from '../lib/cloud-status';
import { NeedsYouCloudAsk } from './NeedsYouCloudAsk';
import '../styles/connectors.css';

type Row = CloudRow & { answered: Record<string, string> };

/**
 * Cloud workspaces on the board, from the cloud host's journal
 * (docs/system/self-hosted-cloud.md §18.1–18.3). Each row shows its state;
 * an open question can be answered here, and one another device answered
 * says so ("Answered on your phone at 10:42"). Only with an approved cloud host.
 */
/** The rows (cloud-status.ts polls them); read again when the cloud status changes. */
export function useCloudRows(status: MacCloudStatus | null): { rows: Row[]; refresh: () => void } {
  const rows = useCloudRowList();
  useEffect(refreshCloudRows, [status]);
  return { rows, refresh: refreshCloudRows };
}

export function NeedsYouCloudRows({ status, rows, refresh }: { status: MacCloudStatus | null; rows: Row[]; refresh: () => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [doc, setDoc] = useState<CloudDoc | null>(null);
  if (!status || status.view.kind !== 'none' || rows.length === 0) return null;
  const answer = (r: Row, chatId: string, askId: string, choice: string | TurnAnswer) => {
    setBusy(askId);
    void window.sideboard
      .answerCloudAsk(r.workspaceId, chatId, askId, choice)
      .then((res) => setNote(res.ok ? null : res.reason === 'already answered' ? 'Already answered on another device.' : (res.reason ?? 'Not answered')))
      .finally(() => {
        setBusy(null);
        refresh();
      });
  };
  const open = (workspaceId: string, chatId: string, docId: string) =>
    void window.sideboard.readCloudDoc(workspaceId, chatId, docId).then((res) => {
      setNote(res.ok ? null : res.reason);
      if (res.ok) setDoc(res.doc);
    });
  return (
    <section className="needs-you-connectors" aria-label="Cloud workspaces">
      {rows.map((r) => {
        const chats = Object.values(r.chats);
        const running = chats.filter((c) => c.turn?.state === 'running').length;
        const asks = Object.values(r.asks).filter((a) => !a.resolvedBy);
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
              {asks.map((a) => (
                <NeedsYouCloudAsk key={a.askId} ask={a} busy={busy !== null} onAnswer={(choice) => answer(r, a.chatId, a.askId, choice)} />
              ))}
              {chats.flatMap((c) =>
                (c.notes ?? []).map((n) => (
                  <div key={`${c.chatId}:${n.id}`} className="settings-hint">
                    {n.reason === 'input-required' ? 'Waits on you' : 'For your orchestrator'}: {n.message}
                  </div>
                )),
              )}
              {chats.some((c) => c.docs?.length) ? (
                <div className="cloud-docs">
                  {chats.flatMap((c) =>
                    (c.docs ?? []).map((d) => (
                      <button key={`${c.chatId}:${d.id}`} type="button" onClick={() => open(r.workspaceId, c.chatId, d.id)}>
                        {d.title}
                      </button>
                    )),
                  )}
                </div>
              ) : null}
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
      {doc ? <CloudDocModal doc={doc} onClose={() => setDoc(null)} /> : null}
    </section>
  );
}
