import { useEffect, useState } from 'react';
import type { CloudRow } from '@sideboard-ai/core';
import { rowDocId, type CloudDoc, type CloudNote } from '@sideboard/cloud-docs';
import { CloudDocModal } from './CloudDocModal';

type Chat = CloudRow['chats'][string];
export type CloudShown = { docs: CloudDoc[]; notes: CloudNote[] };

/**
 * A cloud chat's documents and notes on its workspace's row. The row holds ids
 * only; the titles and text are read from the chat (§26.1).
 */
export function CloudShownList({ chat, shown, onOpen }: { chat: Chat; shown: CloudShown | null; onOpen: (doc: CloudDoc) => void }) {
  return (
    <>
      {(chat.notes ?? []).map((n) => (
        <div key={n.id} className="settings-hint">
          {n.reason === 'input-required' ? 'Waits on you' : 'For your orchestrator'}: {shown?.notes.find((x) => x.id === n.id)?.message ?? 'a note in the chat'}
        </div>
      ))}
      {chat.docs?.length ? (
        <div className="cloud-docs">
          {chat.docs.map((d) => {
            const doc = shown?.docs.find((x) => rowDocId(x.id) === d.id);
            return (
              <button key={d.id} type="button" disabled={!doc} onClick={() => doc && onOpen(doc)}>
                {doc?.title ?? (d.kind === 'schema' ? 'Form' : 'Artifact')}
              </button>
            );
          })}
        </div>
      ) : null}
    </>
  );
}

export function NeedsYouCloudShown({ workspaceId, chat }: { workspaceId: string; chat: Chat }) {
  const [shown, setShown] = useState<CloudShown | null>(null);
  const [reason, setReason] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const docs = (chat.docs ?? []).map((d) => d.id);
  const notes = (chat.notes ?? []).map((n) => n.id);
  // Read again when the row lists something new, or a turn ends (an update keeps its id).
  const key = [...docs, ...notes, chat.turn?.turnId, chat.turn?.state].join(' ');
  useEffect(() => {
    if (!docs.length && !notes.length) return;
    let live = true;
    void window.sideboard.readCloudShown(workspaceId, chat.chatId, { docs, notes }).then((res) => {
      if (!live) return;
      setReason(res.ok ? null : res.reason);
      if (res.ok) setShown(res);
    });
    return () => {
      live = false;
    };
  }, [workspaceId, chat.chatId, key]);
  const doc = shown?.docs.find((d) => d.id === open);
  return (
    <>
      <CloudShownList chat={chat} shown={shown} onOpen={(d) => setOpen(d.id)} />
      {reason && (docs.length || notes.length) ? <div className="settings-hint">{reason}</div> : null}
      {doc ? <CloudDocModal doc={doc} onClose={() => setOpen(null)} /> : null}
    </>
  );
}
