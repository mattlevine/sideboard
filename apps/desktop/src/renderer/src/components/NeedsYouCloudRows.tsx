import { useEffect, useState } from 'react';
import type { CloudNote, CloudRow, MacCloudStatus, TurnAnswer } from '@sideboard-ai/core';
import { useCloudRowList, refreshCloudRows } from '../lib/cloud-status';
import { NeedsYouCloudAsk } from './NeedsYouCloudAsk';
import { NeedsYouCloudShown } from './NeedsYouCloudShown';
import { NeedsYouCloudNote } from './NeedsYouCloudNote';
import { NeedsYouCloudSetup } from './NeedsYouCloudSetup';
import '../styles/connectors.css';

type Row = CloudRow & { answered: Record<string, string>; waitingNotes?: CloudNote[] };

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
              {r.upgrade ? (
                <div className="settings-hint">
                  This workspace and your cloud host are on different versions (stack protocol mismatch; upgrade). It cannot run until they match: if your cloud host is the older one, run <code>sideboard cloud upgrade</code> in a terminal on this Mac.
                </div>
              ) : null}
              <NeedsYouCloudSetup workspaceId={r.workspaceId} setup={r.setup} machine={r.machine} onDone={refresh} />
              {open.map((a) => (
                <NeedsYouCloudAsk key={a.askId} ask={a} busy={busy !== null} onAnswer={(choice) => answer(r, a.chatId, a.askId, choice)} />
              ))}
              {(r.waitingNotes ?? []).map((n) => (
                <NeedsYouCloudNote key={n.noteId} workspaceId={r.workspaceId} note={n} onDone={refresh} />
              ))}
              {chats.map((c) => (
                <NeedsYouCloudShown key={c.chatId} workspaceId={r.workspaceId} chat={c} />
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
