/**
 * The chat a run posts to: the one the person picked, else one its prompt or
 * code names by link or id, else where past runs sent. A job that posts and
 * whose chat cannot be told is blocked, never left to post nowhere.
 */
import { isCloudHarnessId } from '../../harnesses.js';
import type { ScheduledTask } from '../../../store/schedule-types.js';
import type { Thread } from '../../../types/thread.js';
import type { RunPostTarget } from '../run-uses.js';
import type { InventoryAsk } from './asks.js';
import type { PastRuns } from './past-runs.js';
import { saidNotToSend } from './prompt-names.js';

const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const LINKED = /sideboard:\/\/chat\/([\w-]+)/g;
const ANY_ID = new RegExp(`\\b${ID}\\b`, 'g');
/** An id, or the start of one, said to be a chat to send to. */
const SENT_TO = /\b(?:send_to(?:_chat|_peer)?|(?:post|send|report|message)\w*\s+(?:\w+\s+){0,4}?(?:to\s+)?(?:the\s+)?chat)\b["'`:=\s(]*(?:(?:chat|ref|id|thread)\b["'`:=\s]*)*([0-9a-f]{8}[0-9a-f-]{0,28})\b/gi;
const POSTS = /\bsend_to(?:_chat|_peer)?\b|sideboard:\/\/chat\/|\b(?:send|post|message|report)\w*\b[^.!?\n]{0,60}\bchat\b/gi;

export interface PostInput {
  task: Pick<ScheduledTask, 'prompt' | 'threadId' | 'runs' | 'lastThreadId'>;
  past: PastRuns;
  /** The code and command lines of the job. */
  code: string;
  chat: (id: string) => Thread | null;
  picked: string | undefined;
}

export interface Posted {
  postsTo: RunPostTarget | null;
  why: string;
  cannot: string[];
  blockers: string[];
  ask: InventoryAsk | null;
}

export function postTarget(input: PostInput): Posted {
  const { task, past, code } = input;
  const out: Posted = { postsTo: null, why: '', cannot: [], blockers: [], ask: null };
  // The job's own chats are not where it posts.
  const own = new Set([task.threadId, task.lastThreadId, ...task.runs.map((r) => r.threadId)]);
  const found = new Map<string, { named: number; sent: number; chat: Thread }>();
  /** Chats named only where it says not to post. */
  const refused = new Set<string>();
  const note = (ref: string, how: 'named' | 'sent') => {
    const chat = input.chat(ref);
    if (!chat || own.has(chat.id)) return Boolean(chat);
    const had = found.get(chat.id) ?? { named: 0, sent: 0, chat };
    had[how] += 1;
    found.set(chat.id, had);
    return true;
  };
  const said = (text: string, pattern: RegExp) =>
    [...text.matchAll(pattern)].filter((m) => {
      if (!saidNotToSend(text, m.index, m[0])) return true;
      const chat = input.chat(m[1] ?? m[0]);
      if (chat && !own.has(chat.id)) refused.add(chat.id);
      return false;
    });

  const missing = new Set<string>();
  for (const text of [task.prompt, code]) {
    for (const m of said(text, LINKED)) if (!note(m[1]!, 'named')) missing.add(m[1]!);
    for (const m of said(text, SENT_TO)) if (!note(m[1]!, 'named')) missing.add(m[1]!);
    // Any whole id that is a chat on this Mac.
    for (const m of said(text, ANY_ID)) note(m[0], 'named');
  }
  for (const [to, sends] of past.posts) for (let i = 0; i < sends.length; i += 1) note(to, 'sent');
  for (const id of missing) out.cannot.push(`It names a chat to post to (${id.slice(0, 40)}) that is not on this Mac`);

  const picked = input.picked ? input.chat(input.picked) : null;
  const ordered = [...found.values()].sort((a, b) => Number(b.named > 0) - Number(a.named > 0) || b.sent + b.named - (a.sent + a.named));
  const first = picked ?? ordered[0]?.chat ?? null;
  for (const { chat } of ordered) if (first && chat.id !== first.id) out.cannot.push(`It also posts to “${chat.title}”, and a run posts to one chat only`);
  if (!first) {
    // Never silent: the person can still pick it.
    for (const id of refused) out.cannot.push(`Its prompt names the chat “${input.chat(id)?.title}” where it says not to post, so no chat is set`);
    const posts = said(task.prompt, POSTS).length > 0 || /\bsend_to(_chat|_peer)?\b/.test(code) || past.posts.size > 0 || [...past.runTools].some((t) => /(^|__)(send_to_chat|send_to_peer)$/.test(t));
    if (posts && !task.threadId) {
      out.blockers.push('It posts to a chat, and which one could not be told');
      out.ask = { kind: 'post-chat', why: 'Its job sends to a chat' };
    }
    return out;
  }
  if (!isCloudHarnessId(first.agent)) {
    out.cannot.push(`It posts to “${first.title}”, whose agent your cloud does not run`);
    return out;
  }
  out.why = picked ? 'You picked this chat' : 'Runs post to this chat';
  out.postsTo = { chatId: first.id, title: (first.title || 'Chat').slice(0, 200), agent: first.agent, model: first.model || null };
  return out;
}
