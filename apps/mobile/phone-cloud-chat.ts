import { OP_RETRY_MS, type CloudClientState } from '../../packages/core/src/cloud/client/client-state';
import type { MirrorTranscript } from '../../packages/core/src/cloud/mirror-wire';
import type { QueuedItem } from '../../packages/core/src/cloud/queued-wire';
import type { CloudRow } from '../../packages/core/src/cloud/workspace-rows';
import { latestPendingPlanQuestions, type PendingPlanQuestions } from '../../packages/core/src/plan/ask-user';

/**
 * A chat opened from the phone's one list, with the Mac on or off
 * (docs/system/self-hosted-cloud.md §25.7, C10): what is still on its way, the
 * question waiting, and the running turn. No React Native here, so core's
 * tests run it.
 */

/** A chat the Mac leads (read from the host's copy), or one in a cloud workspace. */
export type PhoneChatRef = { chatId: string; title: string } & ({ kind: 'mac' } | { kind: 'cloud'; workspaceId: string });

/** A message the person sent that the chat does not show yet. */
export type PhoneOutgoing = { id: string; text: string; note: string; failed: boolean };

type Said = { role: string; ts?: string };

/** The Mac hands a message to its chat before the next copy reaches the host: until then it is shown here. */
function shownInChat(messages: Said[], at: number): boolean {
  return messages.some((m) => m.role === 'user' && Date.parse(m.ts ?? '') >= at);
}

const NOT_SENT = 'Not sent yet. It goes when your cloud is reachable.';

export function phoneOutgoing(ref: PhoneChatRef, state: Pick<CloudClientState, 'ops'>, queue: QueuedItem[], messages: Said[], now = Date.now()): PhoneOutgoing[] {
  const out = new Map<string, PhoneOutgoing>();
  for (const item of queue) {
    const m = item.message;
    if (m.chatId !== ref.chatId || ref.kind !== 'mac') continue;
    if (item.state === 'delivered' && shownInChat(messages, m.at)) continue;
    const note =
      item.state === 'waiting' ? 'Waiting for your Mac.'
      : item.state === 'held' ? 'Your Mac will ask before sending this.'
      : item.state === 'delivered' ? 'Delivered to your Mac.'
      : `Not sent: ${item.reason ?? 'your Mac refused it'}.`;
    out.set(m.id, { id: m.id, text: m.text, note, failed: item.state === 'refused' });
  }
  for (const { op, transmitted } of state.ops) {
    if (now - op.createdAt >= OP_RETRY_MS) continue;
    const message = (op.payload as { message?: { chatId?: string; text?: string } }).message;
    const mac = ref.kind === 'mac' && op.kind === 'mac-message' && message?.chatId === ref.chatId;
    const cloud = ref.kind === 'cloud' && op.kind === 'send' && op.target === `workspace:${ref.workspaceId}` && op.payload.chatId === ref.chatId;
    if ((!mac && !cloud) || out.has(op.opId)) continue;
    const text = String((mac ? message?.text : op.payload.text) ?? '');
    out.set(op.opId, { id: op.opId, text, note: transmitted ? 'Sending. Not confirmed yet.' : NOT_SENT, failed: false });
  }
  return [...out.values()];
}

/**
 * The question a Mac chat waits on, from its mirrored messages. `signature` is
 * what the answer is bound to: the Mac refuses it for any other question.
 */
export function phoneMacAsk(page: Pick<MirrorTranscript, 'messages' | 'status'>, waits: boolean, outgoing: PhoneOutgoing[]): PendingPlanQuestions | null {
  if (!waits) return null;
  return latestPendingPlanQuestions({ messages: page.messages, status: page.status, userReplied: outgoing.some((o) => !o.failed) });
}

export type PhoneCloudAsk = { askId: string; header: string; options: string[] };

export function phoneCloudAsks(row: CloudRow | undefined, chatId: string): PhoneCloudAsk[] {
  return Object.values(row?.asks ?? {})
    .filter((a) => a.chatId === chatId && !a.resolvedBy)
    .sort((a, b) => a.at - b.at)
    .map(({ askId, header, options }) => ({ askId, header, options }));
}

/** The turn Stop would end, or null. */
export function phoneCloudTurn(row: CloudRow | undefined, chatId: string): string | null {
  const turn = row?.chats[chatId]?.turn;
  return turn && turn.state === 'running' ? turn.turnId : null;
}

/** An operation in flight is left alone; an older one is sent again, under the same id. */
const RESEND_AFTER_MS = 60_000;

export function phoneReplayDue(state: Pick<CloudClientState, 'ops'>, now = Date.now()): boolean {
  return state.ops.length > 0 && state.ops.every((o) => !o.lastSentAt || now - o.lastSentAt >= RESEND_AFTER_MS);
}
