import { getOrchestrator } from '../orchestrator/orchestrator.js';
import { ensureLead } from '../store/global-workspace.js';
import { fromPerson } from '../store/person-turn.js';
import { readThread } from '../store/thread-store.js';
import type { Thread } from '../types/thread.js';
import { SLACK_LISTEN_STOPPED_REPLY, SLACK_LISTEN_TIMEOUT_REPLY } from './deferred-reply.js';
import { isSlackStopCommand, type SlackInboundMessage } from './socket-mode.js';

/** A Slack DM goes to the lead; a channel @mention keeps its own coordinator (public reply, private memory). */
export function isLeadSlackDm(msg: SlackInboundMessage): boolean {
  return msg.kind !== 'mention';
}

/** DMs reach the lead in arrival order: the thread lock inside `send` does not keep it. */
let submitChain: Promise<unknown> = Promise.resolve();

function inOrder<T>(submit: () => Promise<T>): Promise<T> {
  const run = submitChain.then(submit, submit);
  submitChain = run.catch(() => undefined);
  return run;
}

const LEAD_DM_TIMEOUT_MS = 14 * 60 * 1000;
const POLL_MS = 500;

/**
 * The reply to one DM: the agent text of the turn whose prompt holds this DM
 * (queued prompts can be joined into one turn), sent at or after `sentAt`. Null while that turn has not
 * finished (still queued behind other work, or running).
 */
export function leadTurnReplyFor(
  thread: Thread,
  prompt: string,
  sentAt: string,
): { text: string; status: Thread['status'] } | null {
  const msgs = thread.messages;
  const start = msgs.findIndex((m) => m.role === 'user' && (m.text ?? '').includes(prompt) && (m.ts ?? '') >= sentAt);
  if (start < 0) return null;
  const nextUser = msgs.findIndex((m, i) => i > start && m.role === 'user');
  const busy = thread.status === 'running' || thread.status === 'queued';
  if (nextUser < 0 && busy) return null;
  const end = nextUser < 0 ? msgs.length : nextUser;
  const text = msgs
    .slice(start + 1, end)
    .filter((m) => m.role === 'agent')
    .map((m) => m.text?.trim() ?? '')
    .filter(Boolean)
    .join('\n\n');
  return { text, status: thread.status };
}

/**
 * A DM from the person who connected Slack, handled by their lead (Next 5).
 * It queues behind work the lead is already doing (never interrupt-and-replace,
 * never superseded by a later message), posts nothing while queued, binds no
 * Slack reply target (so the lead's desktop turns are never relayed), and
 * replies with the text of its own turn only.
 */
export async function handleLeadSlackDm(
  msg: SlackInboundMessage,
  deps: {
    prompt: string;
    post: (text: string) => Promise<void>;
    log: (line: string) => void;
    now?: () => Date;
    timeoutMs?: number;
  },
): Promise<void> {
  const orch = getOrchestrator();
  const lead = ensureLead();
  if (isSlackStopCommand(msg.text)) {
    await inOrder(async () => {
      const live = readThread(lead.id);
      if (live && (live.status === 'running' || live.status === 'queued')) {
        orch.stop(lead.id, { clearQueue: false, notifyParent: false });
      }
    });
    await deps.post(SLACK_LISTEN_STOPPED_REPLY);
    return;
  }
  const sentAt = await inOrder(async () => {
    const at = (deps.now?.() ?? new Date()).toISOString();
    await orch.send(lead.id, fromPerson(lead.id, deps.prompt), { followUp: 'queue' });
    return at;
  });
  deps.log(`lead ${msg.kind} ${msg.ts} → ${lead.id.slice(0, 8)} (queued)`);
  const deadline = Date.now() + (deps.timeoutMs ?? LEAD_DM_TIMEOUT_MS);
  for (;;) {
    const thread = readThread(lead.id);
    const reply = thread ? leadTurnReplyFor(thread, deps.prompt, sentAt) : null;
    if (reply) {
      const text = reply.text || (reply.status === 'stopped' ? SLACK_LISTEN_STOPPED_REPLY : '');
      if (text) await deps.post(text);
      deps.log(`lead replied ${msg.ts} (${text.length} chars)`);
      return;
    }
    if (Date.now() >= deadline) {
      await deps.post(SLACK_LISTEN_TIMEOUT_REPLY);
      return;
    }
    const remaining = Math.max(POLL_MS, deadline - Date.now());
    await orch.waitForTurn(lead.id, remaining).catch(() => undefined);
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
}
