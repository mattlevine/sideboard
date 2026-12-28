import { useState } from 'react';
import { unownedCloudRow, useCloudStatus, type ListedCloudRow } from '../lib/cloud-status';
import { CloudCards } from './CloudCards';
import { useCloudRows } from './NeedsYouCloudRows';

export type CloudOnlyChat = { row: ListedCloudRow; chatId: string; title: string; state: 'Waiting on you' | 'Working' | '' };

/** The chats only the cloud has, filtered by the sidebar's search. */
export function cloudOnlyChats(rows: readonly ListedCloudRow[], query: string): CloudOnlyChat[] {
  const q = query.trim().toLowerCase();
  return rows.flatMap((row) =>
    (row.alone ?? []).flatMap((chatId): CloudOnlyChat[] => {
      const unsent = Object.values(row.unsent ?? {}).find((u) => u.chatId === chatId);
      const title = row.chats[chatId]?.title || unsent?.title || row.title || 'Cloud chat';
      if (q && !`${title} ${row.repo ?? ''}`.toLowerCase().includes(q)) return [];
      const waits = Object.values(row.asks).some((a) => a.chatId === chatId && !a.resolvedBy) || (row.waitingNotes ?? []).some((n) => n.chatId === chatId);
      return [{ row, chatId, title, state: waits ? 'Waiting on you' : row.working?.includes(chatId) ? 'Working' : '' }];
    }),
  );
}

/** One chat's part of a row nothing on this Mac stands for. */
function partFor(row: ListedCloudRow, chatId: string): ListedCloudRow {
  const only = unownedCloudRow(row);
  return {
    ...only,
    asks: Object.fromEntries(Object.entries(only.asks).filter(([, a]) => a.chatId === chatId)),
    answered: Object.fromEntries(Object.entries(only.answered).filter(([askId]) => only.asks[askId]?.chatId === chatId)),
    waitingNotes: (only.waitingNotes ?? []).filter((n) => n.chatId === chatId),
  };
}

/**
 * Cloud work with no chat on this Mac (its project is not here), whether it is
 * idle, working or waiting: listed once, here (docs/system/self-hosted-cloud.md,
 * "One entry per agent"). A chat that is on this Mac is its own sidebar row.
 */
export function SidebarCloudOnly({ query }: { query: string }) {
  const status = useCloudStatus();
  const { rows, refresh } = useCloudRows(status);
  const [open, setOpen] = useState<string | null>(null);
  const chats = status?.view.kind === 'none' ? cloudOnlyChats(rows, query) : [];
  if (chats.length === 0) return null;
  return (
    <div className="workspace-group" aria-label="Only in your cloud">
      <div className="workspace-header">
        <div className="workspace-label">
          <span className="workspace-name-btn workspace-tag-section">
            <span className="workspace-name">Only in your cloud</span>
          </span>
        </div>
      </div>
      {chats.map(({ row, chatId, title, state }) => {
        const key = `${row.workspaceId}/${chatId}`;
        return (
          <div key={key}>
            <button type="button" className="cloud-only-row" aria-expanded={open === key} title={row.repo ?? title} onClick={() => setOpen(open === key ? null : key)}>
              <span className="cloud-only-title">{title}</span>
              {state ? <span className="cloud-only-state">{state}</span> : null}
            </button>
            {open === key ? (
              <div className="cloud-only-detail">
                <div className="settings-hint">{row.repo ? `${row.repo}. ` : ''}No chat for this on this Mac. Read and reply to it from your phone.</div>
                <CloudCards row={partFor(row, chatId)} chatIds={[chatId]} onDone={refresh} />
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
