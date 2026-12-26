import type { WorkspaceEvent } from './wire.js';
import type { OpContext } from './workspace-ops.js';
import type { Chat, WsReceipt } from './workspace-store.js';

/**
 * The person's Stop (docs/system/self-hosted-cloud.md §18.4, §26.5). It names
 * what it is about, so a delayed one never stops anything newer: the turn they
 * saw (`turnId`), the messages of theirs the workspace may have (`sends`: the
 * turn that answers one is stopped, also one still starting), and the ones they
 * never saw delivered (`cancel`: out of the queue, or refused on arrival).
 */

const ids = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string').slice(0, 64) : []);

export function applyStop(ctx: OpContext, chat: Chat | null, chatId: string, p: Record<string, unknown>, receipt: (state: WsReceipt['state'], outcome: Record<string, unknown>) => WsReceipt) {
  const cancel = ids(p.cancel);
  const about = new Set([...ids(p.sends), ...cancel]);
  // One that has not arrived is refused when it does.
  const never = cancel.filter((id) => !ctx.store.receipt(id));
  for (const id of never) ctx.store.putReceipt({ opId: id, fp: '', owner: `workspace:${ctx.workspaceId}`, state: 'refused', outcome: { reason: 'stopped' }, at: ctx.now() });
  const current = ctx.running.get(chatId) ?? null;
  const answering = current ? chat?.turns.find((t) => t.turnId === current.turnId)?.sendOpId : undefined;
  const hit = current && (current.turnId === p.turnId || (answering !== undefined && about.has(answering))) ? current : null;
  // A turn still fetching its launch env has no slot yet: the message at the head of the queue is it.
  const starting = !current && chat?.queue[0] && about.has(chat.queue[0].opId) ? chat.queue[0] : null;
  const dropped = !chat ? [] : hit && p.dropQueue === true ? [...chat.queue] : chat.queue.filter((q) => cancel.includes(q.opId) || q === starting);
  if (chat && dropped.length > 0) {
    chat.queue = chat.queue.filter((q) => !dropped.includes(q));
    ctx.store.upsertChat(chat);
  }
  const events: [WorkspaceEvent['kind'], Record<string, unknown>][] = [];
  if (hit) events.push(['turn', { chatId, turnId: hit.turnId, state: 'stopping', dropped: dropped.length }]);
  if (chat && dropped.length > 0) events.push(['row', { chatId, queued: chat.queue.length }]);
  const cancelled = [...never, ...dropped.map((d) => d.opId)];
  if (!hit && !starting && cancelled.length === 0) return { events, receipt: receipt('applied', { noop: 'already finished' }) };
  const after = async (): Promise<void> => {
    // A turn still fetching its launch env never spawns, and the queue waits unless dropped.
    if (hit || starting) {
      ctx.asks.stopped(chatId);
      ctx.chats.stop(chatId, { clearQueue: p.dropQueue === true });
    }
    await ctx.chats.unqueue(chatId, dropped.map((d) => d.text));
  };
  return { events, after, receipt: receipt('applied', { stopped: hit?.turnId ?? null, dropped: dropped.map((d) => d.opId), cancelled }) };
}
