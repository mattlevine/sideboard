import { useEffect, useState } from 'react';
import type { IpcApi } from '@sideboard-ai/core';
import type { CloudBadge } from './CloudIcon';

/** What the composer says about a chat the cloud runs (docs/system/self-hosted-cloud.md §26.5, C2). */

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

/** What can be done about a message typed here that the cloud does not have. */
function PendingSendActions({ threadId, send }: { threadId: string; send: Pending }) {
  const [busy, setBusy] = useState(false);
  const button = (how: 'retry' | 'discard' | 'cancel', label: string) => (
    <button
      type="button"
      className="plan-ready-btn"
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void window.sideboard.settleCloudSend(threadId, send.opId, how).finally(() => setBusy(false));
      }}
    >
      {label}
    </button>
  );
  return (
    <>
      {send.state === 'waiting' && button('cancel', 'Don’t send')}
      {send.state === 'failed' && (
        <>
          {button('retry', 'Retry')}
          {button('discard', 'Discard')}
        </>
      )}
    </>
  );
}

const PENDING_LABEL = { waiting: 'Message not delivered yet', stopping: 'Stopping a message', cancelling: 'Cancelling a message', failed: 'Message not sent' };

function pendingBadge(threadId: string, send: Pending): CloudBadge {
  const short = send.text.length > 80 ? `${send.text.slice(0, 80)}…` : send.text;
  const text = {
    waiting: `Not delivered yet: “${short}”. It goes when your cloud is reachable.`,
    stopping: `Stopping: “${short}”. Waiting for your cloud to confirm.`,
    cancelling: `Cancelling: “${short}”. Waiting for your cloud to confirm.`,
    failed: `Not sent: “${short}”. ${send.why ?? ''}`,
  }[send.state];
  const actions = send.state === 'waiting' || send.state === 'failed' ? <PendingSendActions threadId={threadId} send={send} /> : undefined;
  return { key: `send-${send.opId}`, icon: 'unsent', label: PENDING_LABEL[send.state], needsYou: send.state === 'failed', text, actions };
}

/** A cloud-run chat's states, as icons. None for a chat of this Mac. */
export function cloudChatBadges(threadId: string, cloud: CloudChat, status: string): CloudBadge[] {
  if (!cloud) return [];
  const out: CloudBadge[] = [];
  if (cloud.limit) out.push({ key: 'limit', icon: 'spend', label: 'Spend limit not set yet', text: `This workspace’s spend limit is not set yet: ${cloud.limit}. It is tried again every few minutes.` });
  for (const send of cloud.pending ?? []) out.push(pendingBadge(threadId, send));
  if (status === 'running') out.push({ key: 'running', icon: 'cloud', label: 'Running in your cloud', text: 'Running in your cloud' });
  if (cloud.worktree === 'making') out.push({ key: 'copy', icon: 'waiting', label: 'Making this Mac’s copy', text: 'Making this Mac’s copy of the workspace…' });
  if (cloud.worktree === 'failed') out.push({ key: 'copy', icon: 'problem', label: 'No copy on this Mac', text: `This Mac’s copy of the workspace could not be made: ${cloud.why}. The chat still works; it is tried again while it is open.` });
  return out;
}
