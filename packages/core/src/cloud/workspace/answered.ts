import type { TurnAnswer, TurnAsk } from '../turn-ask.js';
import type { AskDecision, AskDesk } from './ask-desk.js';
import type { CloudChats } from './cloud-chats.js';
import type { Chat, WorkspaceStore } from './workspace-store.js';

/** What an accepted answer does (docs/system/self-hosted-cloud.md §26.1, F2). */

export type AnsweredDeps = {
  store: WorkspaceStore;
  asks: AskDesk;
  chats: CloudChats;
  now(): number;
  send(chatId: string, title: string, text: string): Promise<void>;
};

/** A question raised by the host's setup or a test: its header and choices, and nothing to continue. */
export function listedQuestion(header: string, options: string[]): TurnAsk {
  return { kind: 'question', questions: [{ question: header.slice(0, 200), options: options.slice(0, 8).map((o) => ({ label: o.slice(0, 60) })) }], other: options.length === 0 };
}

export const IMPLEMENT_PLAN = 'I approve the plan. Implement it now.';

/** The message that carries an answer to a turn that is no longer waiting for it. */
export function continuationText(ask: TurnAsk, answer: TurnAnswer): string | null {
  const note = answer.note ? ` ${answer.note}` : '';
  if (ask.kind === 'plan') return answer.decision === 'allow' ? IMPLEMENT_PLAN : `Keep planning.${note}`;
  if (ask.kind !== 'question') return null;
  if (answer.decision === 'deny') return `I dismissed your question.${note}`;
  return `My answer to your question:\n${ask.questions.map((q, i) => `- ${q.question} → ${answer.values?.[i] ?? ''}`).join('\n')}`;
}

/**
 * Inside the answer's commit: an approved plan takes its chat out of plan mode,
 * and an answer nobody waits for becomes the chat's next message, queued in the
 * same commit so a machine that stops now still sends it. Returns what follows.
 */
export function answered(deps: AnsweredDeps, chat: Chat, opId: string, taken: NonNullable<AskDecision['taken']>): () => Promise<void> {
  const { ask, content, answer } = taken;
  const approved = content.kind === 'plan' && answer.decision === 'allow';
  const text = !deps.asks.isWaiting(ask.askId) && ask.from === 'turn' ? continuationText(content, answer) : null;
  if (text && chat.state === 'open') {
    chat.queue.push({ opId, text, at: deps.now() });
    deps.store.upsertChat(chat);
  }
  return async () => {
    if (approved) deps.chats.setPlanMode(chat.chatId, false);
    if (text && chat.state === 'open') await deps.send(chat.chatId, chat.title, text);
    else deps.asks.deliver(ask.askId, answer);
  };
}
