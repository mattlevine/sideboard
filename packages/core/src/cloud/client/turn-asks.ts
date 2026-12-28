import { computeLogState } from '../revocation-log.js';
import { isDeadCopy } from '../cloud-copies.js';
import { answeredText, visibleRows, type CloudAskView } from '../workspace-rows.js';
import type { CloudClient } from './cloud-client.js';

/**
 * What cloud turns are waiting on the person for, for Needs you
 * (docs/system/self-hosted-cloud.md §25.7, C12): every open question,
 * permission prompt and plan in every cloud workspace's row, and for a few
 * minutes the ones another device answered, so this one says who did. Read
 * from the saved rows, so nothing here needs the Mac. No Node APIs.
 */

export type CloudTurnAsk = {
  workspaceId: string;
  chatId: string;
  /** The chat's title, and the repo (or the workspace's title) it is in. */
  chat: string;
  place: string;
  ask: CloudAskView;
  /** "Answered on your Mac at 10:42: yes": another device answered it. Nothing left to tap. */
  answered: string | null;
  /** This device's answer is saved and the workspace has not taken it: nothing to tap until it does. */
  waiting: boolean;
};

/** How long an ask another device answered stays, saying so. */
export const ANSWERED_SHOWN_MS = 10 * 60_000;

/** Who each device key is, as the owner's signed list names it; the owner Mac has no entry of its own. */
function deviceNames(client: CloudClient): Record<string, string> {
  const { bootstrapKey, log, applied, pinnedHostKey } = client.state;
  if (!bootstrapKey) return {};
  const host = client.hostKey ?? pinnedHostKey ?? '';
  const state = computeLogState(log, { host, bootstrapKeys: new Set([bootstrapKey]), applied: new Set(applied) });
  return state.owner ? { ...state.labels, [state.owner]: 'your Mac' } : state.labels;
}

const clock = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });

/** Open ones oldest first, then the ones answered elsewhere. */
export function cloudTurnAsks(client: CloudClient | null, now = client?.now() ?? Date.now()): CloudTurnAsk[] {
  if (!client) return [];
  const me = client.device.publicKey;
  let names: Record<string, string> | null = null;
  const out: CloudTurnAsk[] = [];
  for (const row of visibleRows(client.state.rows ?? {})) {
    if (isDeadCopy(row)) continue; // a stopped or handed-back copy never asks
    for (const ask of Object.values(row.asks)) {
      const chat = row.chats[ask.chatId];
      if (chat?.archived) continue;
      let answered: string | null = null;
      if (ask.resolvedBy) {
        if (ask.withdrawn || now - (ask.resolvedAt ?? 0) > ANSWERED_SHOWN_MS) continue;
        answered = answeredText(ask, (names ??= deviceNames(client)), me, clock);
        if (!answered) continue;
      }
      const title = chat?.title || row.title || 'Chat';
      const waiting = client.state.ops.some((o) => o.op.kind === 'answer' && o.op.target === `workspace:${row.workspaceId}` && o.op.payload.askId === ask.askId);
      out.push({ workspaceId: row.workspaceId, chatId: ask.chatId, chat: title, place: row.repo || row.title || 'Cloud workspace', ask, answered, waiting });
    }
  }
  return out.sort((a, b) => Number(Boolean(a.answered)) - Number(Boolean(b.answered)) || a.ask.at - b.ask.at);
}

/** The ones still waiting, for the counts. */
export function openTurnAsks(asks: CloudTurnAsk[]): CloudTurnAsk[] {
  return asks.filter((a) => !a.answered);
}
