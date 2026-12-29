import { useState } from 'react';
import type { TurnAnswer } from '@sideboard-ai/core';
import { useCloudStatus, type ListedCloudRow } from '../lib/cloud-status';
import { NeedsYouCloudAsk } from './NeedsYouCloudAsk';
import { NeedsYouCloudNote } from './NeedsYouCloudNote';
import { NeedsYouCloudSetup } from './NeedsYouCloudSetup';
import { NeedsYouCloudShown } from './NeedsYouCloudShown';
import { useCloudRows } from './NeedsYouCloudRows';
import '../styles/connectors.css';

/**
 * What waits in the cloud for some chats of one workspace: the upgrade and
 * setup lines, open questions, notes for this Mac, what was presented, and what
 * another device answered (docs/system/self-hosted-cloud.md §18).
 */
export function CloudCards({ row, chatIds, onDone, inChat }: { row: ListedCloudRow; chatIds: readonly string[]; onDone: () => void; /** The open chat says the version and setup as icons by its composer (ComposerCloudIcons.tsx). */ inChat?: boolean }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const open = Object.values(row.asks).filter((a) => !a.resolvedBy);
  const answer = (chatId: string, askId: string, choice: string | TurnAnswer) => {
    setBusy(askId);
    void window.sideboard
      .answerCloudAsk(row.workspaceId, chatId, askId, choice)
      .then((res) => setMessage(res.ok ? null : res.reason === 'already answered' ? 'Already answered on another device.' : (res.reason ?? 'Not answered')))
      .finally(() => {
        setBusy(null);
        onDone();
      });
  };
  return (
    <>
      {row.upgrade && !inChat ? (
        <div className="settings-hint">
          This workspace and your cloud host are on different versions (stack protocol mismatch; upgrade). It cannot run until they match: if your cloud host is the older one, run <code>sideboard cloud upgrade</code> in a terminal on this Mac.
        </div>
      ) : null}
      {inChat ? null : <NeedsYouCloudSetup workspaceId={row.workspaceId} setup={row.setup} machine={row.machine} onDone={onDone} />}
      {open.map((a) => (
        <NeedsYouCloudAsk key={a.askId} ask={a} busy={busy !== null} onAnswer={(choice) => answer(a.chatId, a.askId, choice)} />
      ))}
      {(row.waitingNotes ?? []).map((n) => (
        <NeedsYouCloudNote key={n.noteId} workspaceId={row.workspaceId} note={n} onDone={onDone} />
      ))}
      {chatIds.map((id) => (row.chats[id] ? <NeedsYouCloudShown key={id} workspaceId={row.workspaceId} chat={row.chats[id]} /> : null))}
      {Object.values(row.answered).map((text) => (
        <div key={text} className="settings-hint">
          {text}
        </div>
      ))}
      {message ? <div className="settings-hint">{message}</div> : null}
    </>
  );
}

/** The part of each row that belongs to one chat of this Mac: usually one, two when an older copy still holds a note. */
export function chatCloudRows(rows: readonly ListedCloudRow[], threadId: string): { row: ListedCloudRow; chatId: string }[] {
  return rows.flatMap((row) => {
    const own = row.own ?? {};
    const chatId = Object.keys(own).find((id) => own[id] === threadId);
    if (!chatId) return [];
    // A note whose chat is not listed is the first chat's to show.
    const first = Object.keys(own)[0] === chatId;
    const mine = (id: string) => id === chatId || (first && !own[id] && !row.alone?.includes(id));
    return [{
      chatId,
      row: {
        ...row,
        asks: Object.fromEntries(Object.entries(row.asks).filter(([, a]) => a.chatId === chatId)),
        answered: Object.fromEntries(Object.entries(row.answered).filter(([askId]) => row.asks[askId]?.chatId === chatId)),
        waitingNotes: (row.waitingNotes ?? []).filter((n) => mine(n.chatId)),
      },
    }];
  });
}

/** The cloud's cards on the chat they belong to: in its chat pane and on its Needs you card. */
export function ChatCloudCards({ threadId, fallback = null, inChat }: { threadId: string; fallback?: React.ReactNode; inChat?: boolean }) {
  const status = useCloudStatus();
  const { rows, refresh } = useCloudRows(status);
  const found = status?.view.kind === 'none' ? chatCloudRows(rows, threadId) : [];
  if (found.length === 0) return <>{fallback}</>;
  return (
    <div className="chat-cloud-cards">
      {found.map(({ row, chatId }) => (
        <CloudCards key={row.workspaceId} row={row} chatIds={[chatId]} onDone={refresh} inChat={inChat} />
      ))}
    </div>
  );
}
