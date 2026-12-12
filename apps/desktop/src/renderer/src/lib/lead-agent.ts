import { useEffect, useState } from 'react';
import type { Thread } from '@sideboard-ai/core';
import { GLOBAL_WORKSPACE_ID } from './global-workspace';

/**
 * The lead agent's live chat id, from the record core keeps
 * (`packages/core/src/store/lead-agent.ts`). Who the lead is is not on the
 * chat, so the renderer asks again whenever the orchestration chats change
 * (a new lead, a quota continuation, an archive).
 */
export function useLeadAgentId(threads: readonly Thread[]): string | null {
  const [leadId, setLeadId] = useState<string | null>(null);
  const key = threads
    .filter((t) => t.repoPath === GLOBAL_WORKSPACE_ID)
    .map((t) => `${t.id}:${t.status}`)
    .join(',');
  useEffect(() => {
    let live = true;
    void window.sideboard
      .getLeadAgent()
      .then((info) => {
        if (live) setLeadId(info.threadId);
      })
      .catch(() => {
        if (live) setLeadId(null);
      });
    return () => {
      live = false;
    };
  }, [key]);
  return leadId;
}


/** True when `threadId` is the lead's live chat. */
export function useIsLeadChat(threadId: string): boolean {
  const [isLead, setIsLead] = useState(false);
  useEffect(() => {
    let live = true;
    void window.sideboard
      .getLeadAgent()
      .then((info) => {
        if (live) setIsLead(info.threadId === threadId);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [threadId]);
  return isLead;
}
