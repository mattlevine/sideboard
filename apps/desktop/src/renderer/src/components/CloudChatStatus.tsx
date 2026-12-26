import { useEffect, useState } from 'react';
import type { IpcApi } from '@sideboard-ai/core';

/** What the chat pane says about a chat the cloud runs (docs/system/self-hosted-cloud.md §26.5, C2). */

export type CloudChat = Awaited<ReturnType<IpcApi['openCloudChat']>>;

export const CLOUD_NO_ATTACHMENTS = 'This chat runs in your cloud, which cannot take attachments yet. Put the text in the message, or commit and push the file.';

/** While something is being made or sent, asked again this often; after a failure, less often. */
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
      const changing = cloud?.worktree === 'making' || cloud?.pending?.some((p) => p.state !== 'failed');
      if (cloud && (changing || cloud.worktree !== 'ready')) timer = setTimeout(() => void ask(), changing ? MAKING_MS : FAILED_MS);
    };
    void ask();
    return () => {
      over = true;
      clearTimeout(timer);
    };
  }, [threadId, updatedAt, status]);
  return found.id === threadId ? found.cloud : null;
}

type Pending = NonNullable<NonNullable<CloudChat>['pending']>[number];

/** A message typed here that the cloud does not have, with what can be done about it. */
function PendingSend({ threadId, send }: { threadId: string; send: Pending }) {
  const [busy, setBusy] = useState(false);
  const act = (what: () => Promise<unknown>) => () => {
    setBusy(true);
    void what().finally(() => setBusy(false));
  };
  const settle = (how: 'retry' | 'discard' | 'cancel') => act(() => window.sideboard.settleCloudSend(threadId, send.opId, how));
  const short = send.text.length > 80 ? `${send.text.slice(0, 80)}…` : send.text;
  return (
    <div className={`cloud-chat-status send ${send.state}`} role="status">
      <span className="cloud-chat-status-text">
        {send.state === 'waiting' && `Not delivered yet: “${short}”. It goes when your cloud is reachable.`}
        {send.state === 'stopping' && `Stopping: “${short}”. Waiting for your cloud to confirm.`}
        {send.state === 'cancelling' && `Cancelling: “${short}”. Waiting for your cloud to confirm.`}
        {send.state === 'failed' && `Not sent: “${short}”. ${send.why ?? ''}`}
      </span>
      {send.state === 'waiting' && (
        <button type="button" disabled={busy} onClick={settle('cancel')}>
          Don’t send
        </button>
      )}
      {send.state === 'failed' && (
        <>
          <button type="button" disabled={busy} onClick={settle('retry')}>
            Retry
          </button>
          <button type="button" disabled={busy} onClick={settle('discard')}>
            Discard
          </button>
        </>
      )}
    </div>
  );
}

export function CloudChatStatus({ threadId, cloud, status }: { threadId: string; cloud: CloudChat; status: string }) {
  if (!cloud) return null;
  return (
    <>
      {cloud.limit && (
        <div className="cloud-chat-status" role="status">
          <span className="cloud-chat-status-text">This workspace’s spend limit is not set yet: {cloud.limit}. It is tried again every few minutes.</span>
        </div>
      )}
      {cloud.pending?.map((send) => <PendingSend key={send.opId} threadId={threadId} send={send} />)}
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
