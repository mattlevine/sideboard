import { useEffect, useState } from 'react';
import type { IpcApi } from '@sideboard-ai/core';

/** What the chat pane says about a chat the cloud runs (docs/system/self-hosted-cloud.md §26.5, C2). */

export type CloudChat = Awaited<ReturnType<IpcApi['openCloudChat']>>;

export const CLOUD_NO_ATTACHMENTS = 'This chat runs in your cloud, which cannot take attachments yet. Put the text in the message, or commit and push the file.';

/** While this Mac's copy is being made, asked again this often; after a failure, less often. */
const MAKING_MS = 2000;
const FAILED_MS = 30_000;

/**
 * The open chat's cloud state, null for a chat of this Mac. Asking is also what
 * tells the Mac the person opened it, so a worktree that waits gets made.
 */
export function useCloudChat(threadId: string, updatedAt: string, status: string): CloudChat {
  const [found, setFound] = useState<{ id: string; cloud: CloudChat }>({ id: threadId, cloud: null });
  useEffect(() => {
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      const cloud = (await window.sideboard.openCloudChat?.(threadId).catch(() => null)) ?? null;
      if (over) return;
      setFound({ id: threadId, cloud });
      if (cloud && cloud.worktree !== 'ready') timer = setTimeout(() => void ask(), cloud.worktree === 'making' ? MAKING_MS : FAILED_MS);
    };
    void ask();
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, [threadId, updatedAt, status]);
  return found.id === threadId ? found.cloud : null;
}

export function CloudChatStatus({ cloud, status }: { cloud: CloudChat; status: string }) {
  if (!cloud) return null;
  return (
    <>
      {status === 'running' && (
        <div className="cloud-chat-status running" role="status">
          <span className="cloud-chat-status-dot" aria-hidden="true" />
          Running in your cloud
        </div>
      )}
      {cloud.worktree === 'making' && (
        <div className="cloud-chat-status" role="status">
          Making this Mac’s copy of the workspace…
        </div>
      )}
      {cloud.worktree === 'failed' && (
        <div className="cloud-chat-status" role="status">
          This Mac’s copy of the workspace could not be made: {cloud.why}. The chat still works; it is tried again while it is open.
        </div>
      )}
    </>
  );
}
