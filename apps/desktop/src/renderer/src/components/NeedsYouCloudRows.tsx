import { useEffect } from 'react';
import type { MacCloudStatus } from '@sideboard-ai/core';
import { openCloudQuestions, refreshCloudRows, unownedCloudRow, useCloudRowList, type ListedCloudRow } from '../lib/cloud-status';
import { CloudCards } from './CloudCards';
import '../styles/connectors.css';

/** The rows (cloud-status.ts polls them); read again when the cloud status changes. */
export function useCloudRows(status: MacCloudStatus | null): { rows: ListedCloudRow[]; refresh: () => void } {
  const rows = useCloudRowList();
  useEffect(refreshCloudRows, [status]);
  return { rows, refresh: refreshCloudRows };
}

/**
 * Cloud work no chat of this Mac stands for, and only while it has something
 * for the person to answer. A chat that is on this Mac is that chat's row,
 * with these cards on it (CloudCards.tsx): one entry per agent.
 */
export function NeedsYouCloudRows({ status, rows, refresh }: { status: MacCloudStatus | null; rows: ListedCloudRow[]; refresh: () => void }) {
  if (!status || status.view.kind !== 'none') return null;
  const waiting = rows.map(unownedCloudRow).filter((r) => openCloudQuestions([r]) > 0);
  if (waiting.length === 0) return null;
  return (
    <section className="needs-you-connectors" aria-label="Only in your cloud">
      {waiting.map((r) => (
        <div key={r.workspaceId} className="connector-request">
          <div className="connector-request-text">
            <div>
              <strong>{r.title || r.workspaceId}</strong>
              <span className="board-badge cloud-mark">Cloud</span>
            </div>
            <CloudCards row={r} chatIds={Object.keys(r.chats).filter((id) => !r.own?.[id])} onDone={refresh} />
          </div>
        </div>
      ))}
    </section>
  );
}
