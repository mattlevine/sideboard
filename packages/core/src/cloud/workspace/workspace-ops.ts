import { readAskedBy, type AskedBy } from '../asked-by.js';
import { opFingerprint } from '../op-envelope.js';
import { answered, type AnsweredDeps } from './answered.js';
import type { AskDesk } from './ask-desk.js';
import type { CloudChats } from './cloud-chats.js';
import type { Chat, WorkspaceStore, WsReceipt } from './workspace-store.js';
import type { WorkspaceEvent, WorkspaceToHost } from './wire.js';
import { applyPromptRun, type SendExtras } from './prompt-run.js';
import { PROMPT_RUN_OP } from './prompt-run-wire.js';
import { applyStop } from './stop-op.js';
import type { WorkspaceBoot } from './wire.js';

/** A send through the cloud connector is the assistant's, whatever it says (§26.8). */
const askedByOf = (principal: unknown, said: unknown): AskedBy => (String(principal ?? '').startsWith('connector:') ? 'assistant' : readAskedBy(said));

/**
 * A workspace's operations (docs/system/self-hosted-cloud.md §18.3, §18.4):
 * each decided once, one at a time, with its receipt committed with its effect.
 */

export type OpContext = {
  workspaceId: string;
  boot: Pick<WorkspaceBoot, 'kind' | 'promptAutomation' | 'repo'>;
  store: WorkspaceStore;
  chats: CloudChats;
  asks: AskDesk;
  running: ReadonlyMap<string, { turnId: string }>;
  archiving(): boolean;
  /** Work arrived: the machine is not idle. */
  busy(): void;
  now(): number;
  send(msg: WorkspaceToHost): void;
  forward(events: WorkspaceEvent[]): void;
  row(chat: Chat): Record<string, unknown>;
  answerDeps: AnsweredDeps;
  sendAndStart(chatId: string, title: string, text: string, extras?: SendExtras): Promise<void>;
  /** C5: the person's Run setup again. */
  runSetupAgain(): void;
  /** Whether the files a `prompt-run` names are here (run-folder.ts). */
  runFiles?(run: string, digest: string): boolean;
};

export async function applyOp(ctx: OpContext, op: Record<string, unknown>): Promise<void> {
  const opId = String(op.opId ?? '');
  const kind = String(op.kind ?? '');
  const fp = String(op.fp ?? '');
  const reply = (r: WsReceipt) => ctx.send({ type: 'op-result', opId: r.opId, state: r.state, ...(r.outcome ? { outcome: r.outcome } : {}) });
  const prior = ctx.store.receipt(opId);
  if (prior) {
    // `''`: a Stop refused this message before it arrived (stop-op.ts).
    reply(prior.fp === fp || prior.fp === '' ? prior : { ...prior, state: 'refused', outcome: { reason: 'opId-reused' } });
    return;
  }
  const owner = `workspace:${ctx.workspaceId}`;
  if (op.target !== owner || opFingerprint({ kind, target: owner, principal: String(op.principal ?? ""), payload: op.payload }) !== fp) {
    reply({ opId, fp, owner, state: 'refused', outcome: { reason: 'not this workspace’s operation' }, at: ctx.now() });
    return;
  }
  const p = (op.payload ?? {}) as Record<string, unknown>;
  const chatId = typeof p.chatId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(p.chatId) ? p.chatId : null;
  const receipt = (state: WsReceipt['state'], outcome: Record<string, unknown>): WsReceipt => ({ opId, fp, owner, state, outcome, at: ctx.now() });
  let after: (() => void | Promise<void>) | null = null;
  const events = ctx.store.commit(() => {
    // Archive froze this workspace (archive-freeze.ts): nothing more happens here, but Stop always answers.
    if (ctx.archiving() && kind !== 'stop') return { events: [], receipt: receipt('refused', { reason: 'archiving' }) };
    // C5: the person's Run setup again. It is the workspace's, not a chat's.
    if (kind === 'setup') {
      after = () => ctx.runSetupAgain();
      return { events: [], receipt: receipt('applied', {}) };
    }
    if (!chatId) return { events: [], receipt: receipt('refused', { reason: 'no chat' }) };
    let chat = ctx.store.chat(chatId);
    switch (kind) {
      case 'send': {
        const text = typeof p.text === 'string' ? p.text.slice(0, 100_000) : '';
        if (!text) return { events: [], receipt: receipt('refused', { reason: 'empty' }) };
        const created = !chat;
        chat ??= { chatId, title: typeof p.title === 'string' ? p.title.slice(0, 200) : text.slice(0, 60), ...(typeof p.title === 'string' ? {} : { autoTitle: true }), state: 'open', owner: null, startedBy: askedByOf(op.principal, p.askedBy), turns: [], queue: [], createdAt: ctx.now() };
        if (chat.state === 'archived') return { events: [], receipt: receipt('refused', { reason: 'archived' }) };
        const busy = ctx.running.has(chatId) || chat.queue.length > 0;
        chat.queue.push({ opId, text, at: ctx.now() });
        ctx.store.upsertChat(chat);
        ctx.busy();
        const { title } = chat;
        after = () => {
          if (typeof p.planMode === 'boolean') ctx.chats.setPlanMode(chatId, p.planMode, title);
          // Queued first, so a turn that stops waiting on a question finds the message next.
          const sent = busy ? ctx.chats.send(chatId, title, text) : ctx.sendAndStart(chatId, title, text);
          return sent.then(() => ctx.asks.release(chatId));
        };
        return {
          // A new chat’s message is counted by the `send` after it, which says whether it waits.
          events: [...(created ? ([['row', { ...ctx.row(chat), queued: 0 }]] as [WorkspaceEvent['kind'], Record<string, unknown>][]) : []), ['send', { chatId, opId, queued: busy, askedBy: askedByOf(op.principal, p.askedBy), ...(typeof p.planMode === 'boolean' ? { planMode: p.planMode } : {}) }]],
          receipt: receipt('applied', { queued: busy }),
        };
      }
      case PROMPT_RUN_OP: {
        const run = applyPromptRun(ctx, { opId, principal: op.principal, payload: p }, chatId, receipt);
        after = run.after ?? null;
        return { events: run.events, receipt: run.receipt };
      }
      case 'stop': {
        const stop = applyStop(ctx, chat, chatId, p, receipt);
        after = stop.after ?? null;
        return { events: stop.events, receipt: stop.receipt };
      }
      case 'archive': {
        if (!chat) return { events: [], receipt: receipt('refused', { reason: 'no such chat' }) };
        if (chat.state === 'archived') return { events: [], receipt: receipt('applied', { already: true }) };
        chat.state = 'archived';
        const dropped = chat.queue.splice(0);
        ctx.store.upsertChat(chat);
        after = () => {
          ctx.asks.stopped(chatId);
          ctx.chats.archive(chatId);
        };
        return { events: [['archived', { chatId, dropped: dropped.map((d) => d.opId) }]], receipt: receipt('applied', { dropped: dropped.map((d) => d.opId) }) };
      }
      case 'answer': {
        // §18.4: the first valid answer commits, with its receipt. Only a person's signed one counts (ask-desk.ts).
        const decision = ctx.asks.decide(chatId, p);
        after = decision.taken && chat ? answered(ctx.answerDeps, chat, opId, decision.taken) : null;
        return { events: decision.events, receipt: receipt(decision.state, decision.outcome) };
      }
      case 'adopt': {
        if (!chat) return { events: [], receipt: receipt('refused', { reason: 'no such chat' }) };
        const expected = typeof p.expectedOwner === 'string' ? p.expectedOwner : null;
        if (chat.owner !== expected) return { events: [], receipt: receipt('refused', { reason: 'owner changed', owner: chat.owner }) };
        chat.owner = typeof p.owner === 'string' ? p.owner.slice(0, 200) : null;
        ctx.store.upsertChat(chat);
        return { events: [['owner', { chatId, owner: chat.owner }]], receipt: receipt('applied', { owner: chat.owner }) };
      }
      default:
        return { events: [], receipt: receipt('refused', { reason: `unknown operation kind: ${kind}` }) };
    }
  });
  ctx.forward(events);
  // The receipt is committed. The answer follows the effect, so a sender that has it finds the turn there.
  await (after as (() => void | Promise<void>) | null)?.();
  reply(ctx.store.receipt(opId)!);
}
