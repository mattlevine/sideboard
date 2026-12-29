import { OP_RETRY_MS, type CloudClientState } from '../../packages/core/src/cloud/client/client-state';
import type { MirrorTranscript } from '../../packages/core/src/cloud/mirror-wire';
import { questionBinding, type QueuedItem, type QueuedState } from '../../packages/core/src/cloud/queued-wire';
import { askHasText, type CloudAskView, type CloudRow } from '../../packages/core/src/cloud/workspace-rows';
import type { TurnAsk } from '../../packages/core/src/cloud/turn-ask';
import { latestPendingPlanQuestions, type PendingPlanQuestions } from '../../packages/core/src/plan/ask-user';

/**
 * A chat opened from the phone's one list, with the Mac on or off
 * (docs/system/self-hosted-cloud.md §25.7, C10): what is still on its way, the
 * question waiting, and the running turn. No React Native here, so core's
 * tests run it.
 */

/** A chat the Mac leads (read from the host's copy), or one in a cloud workspace. */
/** `moved`: it was open on a cloud copy whose work went back to the Mac, so the host may hold no copy of it. */
export type PhoneChatRef = { chatId: string; title: string } & ({ kind: 'mac'; moved?: true } | { kind: 'cloud'; workspaceId: string });

/**
 * The phone's own copy of a send, kept until the chat shows it or the person
 * dismisses it: what became of it is told even with the cloud out of reach, or
 * once the host has stopped listing it. `unsent`: still in this phone's outbox.
 * `lost`: the host no longer knows of it, so it may or may not have gone.
 */
/**
 * `cloud`: the workspace it went to. `dismissed`: read and put away, and kept so the host's copy does not bring it back.
 * `by`, `why`, `soon`: what the host says of one left for the Mac ({@link QueuedItem}).
 */
export type PhoneSend = { id: string; chatId: string; cloud?: string; text: string; at: number; state: 'unsent' | 'lost' | QueuedState; reason?: string; dismissed?: boolean } & Pick<QueuedItem, 'by' | 'why' | 'soon'>;

/** What the host says of a held one, as a saved copy keeps it. */
const hostSays = ({ state, reason, by, why, soon }: QueuedItem) => ({ state, ...(reason ? { reason } : {}), ...(by ? { by } : {}), ...(why ? { why } : {}), ...(soon ? { soon } : {}) });

/** A message the person sent that the chat does not show yet. `failed`: it can be dismissed. */
export type PhoneOutgoing = { id: string; text: string; note: string; failed: boolean };

type Said = { role: string; ts?: string; text?: string };
type Outbox = Pick<CloudClientState, 'ops'> & Partial<Pick<CloudClientState, 'opsDone'>>;

const TOO_OLD = 'it waited more than 7 days';
const final = (state: PhoneSend['state']) => state === 'refused' || state === 'dropped';

/**
 * The saved copies brought up to date from the outbox and, when it could be
 * read (`queue` not null), from the host.
 */
export function phoneSends(kept: PhoneSend[], state: Outbox, queue: QueuedItem[] | null, now = Date.now()): PhoneSend[] {
  return kept.flatMap((send): PhoneSend[] => {
    if (send.dismissed) return [send];
    const { reason, ...bare } = send;
    const hosted = queue?.find((i) => i.message.id === send.id);
    if (hosted) {
      const { by: _by, why: _why, soon: _soon, ...fresh } = bare;
      return [{ ...fresh, ...hostSays(hosted) }];
    }
    const op = state.ops.find((o) => o.op.opId === send.id);
    if (op) return [now - op.op.createdAt >= OP_RETRY_MS ? { ...bare, state: 'dropped', reason: TOO_OLD } : { ...bare, state: 'unsent', ...(reason ? { reason } : {}) }];
    if (final(send.state)) return [send];
    const done = state.opsDone?.find((d) => d.opId === send.id);
    if (done && done.view !== 'applied') return [{ ...bare, state: 'refused', reason: done.note ?? done.view }];
    // A workspace that took a send has it in its chat.
    if (send.cloud) return [];
    if (queue) return send.state === 'delivered' ? [] : [{ ...bare, state: 'lost' }];
    return [done && send.state === 'unsent' ? { ...bare, state: 'waiting' } : send];
  });
}

/** The Mac hands a message to its chat before the next copy reaches the host: until then it is shown here. */
function shownInChat(messages: Said[], at: number, text?: string): boolean {
  return messages.some((m) => m.role === 'user' && Date.parse(m.ts ?? '') >= at && (text === undefined || (m.text ?? '').includes(text.trim())));
}

/** A `lost` one the chat shows did go: saved as delivered, so the list stops saying it did not. */
export function phoneSendsShown(sends: PhoneSend[], chatId: string, messages: Said[]): PhoneSend[] {
  return sends.map((s): PhoneSend => (s.chatId === chatId && s.state === 'lost' && !s.dismissed && shownInChat(messages, s.at, s.text) ? { ...s, state: 'delivered' } : s));
}

const NOT_SENT = 'Not sent yet. It goes when your cloud is reachable.';

function note(send: PhoneSend, transmitted: boolean): string {
  switch (send.state) {
    case 'unsent':
      return send.reason ? `Not sent yet: ${send.reason}. It will be tried again.` : transmitted ? 'Sending. Not confirmed yet.' : NOT_SENT;
    case 'waiting':
      if (send.by) return 'Your cloud is starting on it.';
      if (send.why) return `Waiting for your Mac. Your cloud is not running it: ${send.why}.`;
      return send.soon ? 'Waiting for your Mac. Your cloud runs it if the Mac stays away.' : 'Waiting for your Mac.';
    case 'held':
      return 'Your Mac will ask before sending this.';
    case 'delivered':
      return send.by ? 'Running in your cloud.' : 'Delivered to your Mac.';
    case 'lost':
      return 'Not confirmed: your cloud no longer has it. Check the chat before sending it again.';
    default:
      return `Not sent: ${send.reason ?? 'your Mac refused it'}.`;
  }
}

export function phoneOutgoing(ref: PhoneChatRef, state: Outbox, queue: QueuedItem[], messages: Said[], sends: PhoneSend[] = []): PhoneOutgoing[] {
  const all = new Map<string, PhoneSend>();
  // By chat, not by side: one still waiting for the Mac stays on screen when the cloud takes the lead (F11).
  const mine = (send: PhoneSend) => send.chatId === ref.chatId;
  for (const send of sends) if (mine(send)) all.set(send.id, send);
  // What the host and the outbox hold without a saved copy here (another install of this key).
  for (const item of queue) {
    const m = item.message;
    if (m.chatId === ref.chatId && !all.has(m.id)) all.set(m.id, { id: m.id, chatId: m.chatId, text: m.text, at: m.at, ...hostSays(item) });
  }
  for (const { op } of state.ops) {
    const message = (op.payload as { message?: { chatId?: string; text?: string } }).message;
    const mac = op.kind === 'mac-message' && message?.chatId === ref.chatId;
    const cloud = ref.kind === 'cloud' && op.kind === 'send' && op.target === `workspace:${ref.workspaceId}` && op.payload.chatId === ref.chatId;
    if ((mac || cloud) && !all.has(op.opId)) all.set(op.opId, { id: op.opId, chatId: ref.chatId, ...(cloud ? { cloud: ref.workspaceId } : {}), text: String((mac ? message?.text : op.payload.text) ?? ''), at: op.createdAt, state: 'unsent' });
  }
  return [...all.values()]
    .filter((send) => !send.dismissed && !(send.state === 'delivered' && shownInChat(messages, send.at)) && !(send.state === 'lost' && shownInChat(messages, send.at, send.text)))
    .sort((a, b) => a.at - b.at)
    .map((send) => ({ id: send.id, text: send.text, note: note(send, state.ops.some((o) => o.op.opId === send.id && o.transmitted)), failed: final(send.state) || send.state === 'lost' }));
}

/** A question a Mac chat waits on. `binding` is what the answer is for: the Mac refuses it for any other asking. */
export type PhoneMacAsk = PendingPlanQuestions & { binding: string };

export function phoneMacAsk(page: Pick<MirrorTranscript, 'messages' | 'status'>, waits: boolean, outgoing: PhoneOutgoing[]): PhoneMacAsk | null {
  if (!waits) return null;
  const pending = latestPendingPlanQuestions({ messages: page.messages, status: page.status, userReplied: outgoing.some((o) => !o.failed) });
  return pending && { ...pending, binding: questionBinding(page.messages.at(-1)?.ts, pending.id, pending.signature) };
}

/** A Mac chat that reads as running: said only with its Mac away, when the phone cannot act on it. */
export function phoneMacNote(status: string | undefined, macOnline: boolean): string | null {
  return status === 'running' && !macOnline ? 'Was working on your Mac. To stop it, open it with your Mac on.' : null;
}

/** What to say when Stop did not reach the turn. */
export function phoneStopNote(reason: string | undefined): string {
  return /owner-offline|did not wake|disconnected/.test(reason ?? '') ? 'Nothing is running: the workspace is stopped.' : 'Stop was not confirmed. Tap it again if it is still working.';
}

/** `content`: set when the header and the one-tap choices do not say all of it. */
export type PhoneCloudAsk = { askId: string; header: string; options: string[]; content?: TurnAsk };

function saysMore(ask: TurnAsk): boolean {
  if (ask.kind !== 'question') return true;
  const [q, ...rest] = ask.questions;
  return rest.length > 0 || Boolean(q!.multiSelect) || q!.question.length > 200 || q!.options.some((o) => o.description);
}

export function phoneCloudAsk({ askId, header, options, content }: CloudAskView): PhoneCloudAsk {
  return { askId, header, options, ...(content && saysMore(content) ? { content } : {}) };
}

export function phoneCloudAsks(row: CloudRow | undefined, chatId: string): PhoneCloudAsk[] {
  return Object.values(row?.asks ?? {})
    .filter((a) => a.chatId === chatId && !a.resolvedBy && askHasText(a))
    .sort((a, b) => a.at - b.at)
    .map(phoneCloudAsk);
}

/** This phone's answer to the ask is saved and the workspace has not taken it: nothing to tap until it does. */
export function phoneAnswerWaiting(ops: CloudClientState['ops'], workspaceId: string, askId: string): boolean {
  return ops.some((o) => o.op.kind === 'answer' && o.op.target === `workspace:${workspaceId}` && o.op.payload.askId === askId);
}

/** The turn Stop would end, or null. */
export function phoneCloudTurn(row: CloudRow | undefined, chatId: string): string | null {
  const turn = row?.chats[chatId]?.turn;
  return turn && turn.state === 'running' ? turn.turnId : null;
}

/** An operation in flight is left alone; an older one is sent again, under the same id. */
const RESEND_AFTER_MS = 60_000;

/** Judged by the oldest operation of each target: what waits behind a stuck one does not count. */
export function phoneReplayDue(state: Pick<CloudClientState, 'ops'>, now = Date.now()): boolean {
  const heads = new Map<string, CloudClientState['ops'][number]>();
  for (const item of state.ops) if (!item.byCaller && !heads.has(item.op.target)) heads.set(item.op.target, item);
  return [...heads.values()].some((o) => !o.lastSentAt || now - o.lastSentAt >= RESEND_AFTER_MS);
}

/** What was typed in a chat sheet that a tapped cloud push closed, by chat id, until the chat opens again. */
const typedBeforePush = new Map<string, string>();

/**
 * One open sheet's hold on its typed text. A message on its way is not typed
 * text any more: it is kept only if it does not go, so reopening the chat never
 * offers to send it twice.
 */
export function typedInSheet(chatId: string) {
  let sending = false;
  let closed = false;
  return {
    kept: (): string => typedBeforePush.get(chatId) ?? '',
    /** The sheet is showing it now. */
    opened: (): void => void typedBeforePush.delete(chatId),
    closedByPush(draft: string): void {
      closed = true;
      if (!sending && draft) typedBeforePush.set(chatId, draft);
    },
    /** Send what was typed. `run` says whether it went. */
    async send(text: string, run: () => Promise<boolean>): Promise<void> {
      sending = true;
      const sent = await run().catch(() => false);
      sending = false;
      if (!sent && closed) typedBeforePush.set(chatId, text);
    },
  };
}
