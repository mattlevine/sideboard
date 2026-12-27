import { archiveRead } from './archive-freeze.js';
import type { AskDesk } from './ask-desk.js';
import type { CloudChats } from './cloud-chats.js';
import type { Chat, WorkspaceStore } from './workspace-store.js';
import type { HostToWorkspace } from './wire.js';

/** What the cloud host reads from a workspace: its rows, a transcript page, or the archive's frozen copy. */

export type ReadDeps = {
  store: WorkspaceStore;
  chats: CloudChats;
  asks: AskDesk;
  running: ReadonlyMap<string, unknown>;
  /** C5: setup runs outside any turn, and the machine is not idle while it does. */
  setupRunning(): boolean;
  startArchiving(): void;
  reply(id: string, body: Record<string, unknown>): void;
};

export function chatRow(deps: Pick<ReadDeps, 'chats' | 'running'>, c: Chat): Record<string, unknown> {
  const last = c.turns[c.turns.length - 1];
  const parked = c.queue.length > 0 && !deps.running.has(c.chatId) && deps.chats.parked(c.chatId);
  return { chatId: c.chatId, title: c.title, ...(c.autoTitle ? { autoTitle: true } : {}), state: c.state, owner: c.owner, ...(c.startedBy ? { startedBy: c.startedBy } : {}), turn: last ? { turnId: last.turnId, state: last.state } : null, queued: c.queue.length, ...(parked ? { parked: true } : {}) };
}

export function answerRead(deps: ReadDeps, msg: Extract<HostToWorkspace, { type: 'read' }>): void {
  const chat = msg.chatId ? deps.store.chat(msg.chatId) : null;
  if (msg.what === 'row') {
    deps.reply(msg.id, { chats: deps.store.allChats().map((c) => chatRow(deps, c)), asks: deps.asks.listed(), notes: Object.values(deps.store.allNotes()), ...(deps.setupRunning() ? { setupRunning: true } : {}) });
  } else if (msg.what === 'transcript' && chat) {
    deps.reply(msg.id, deps.chats.page(chat.chatId, msg.before) as unknown as Record<string, unknown>);
  } else if (msg.what === 'freeze' || msg.what === 'archive-page') {
    void archiveRead({ store: deps.store, startArchiving: () => deps.startArchiving(), runningTurns: () => deps.running.size }, msg).then((body) => deps.reply(msg.id, body));
  } else {
    deps.reply(msg.id, { error: 'not found' });
  }
}

/** `op-status`: what the store's receipts say of each, `none` for one never taken. */
export function receiptsFor(store: WorkspaceStore, ops: { opId: string; owner: string }[]) {
  return ops.map((q) => {
    const r = store.receipt(q.opId);
    return r ? { opId: q.opId, owner: q.owner, state: r.state, ...(r.outcome ? { outcome: r.outcome } : {}) } : { opId: q.opId, owner: q.owner, state: 'none' };
  });
}
