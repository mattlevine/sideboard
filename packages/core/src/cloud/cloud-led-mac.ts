import { isDeepStrictEqual } from 'node:util';
import { readThread, updateThread } from '../store/thread-store.js';
import type { ThreadMessage, ThreadStatus } from '../types/thread.js';
import type { AskedBy } from './asked-by.js';
import type { CloudClient } from './client/cloud-client.js';
import { answerWorkspaceAsk, stopCloudTurn, workspaceOp } from './client/client-flows.js';
import { replayOutbox } from './client/client-outbox.js';
import { readWorkspacePage } from './client/queue-client.js';
import { adoptCloudWorkspaces, type AdoptDeps } from './cloud-led-adopt.js';
import { cloudLinks, patchCloudLink, setCloudTurnRunner, unlinkCloudChat, type CloudLink } from './cloud-led.js';
import { buildCloudWorktree } from './cloud-led-worktree.js';

/**
 * The owner Mac's half of a cloud-run chat (docs/system/self-hosted-cloud.md
 * §26.5, C2): send, Stop and the transcript page, over this Mac's enrolled
 * session. No separate view: what comes back is written into the chat's own
 * record, which the chat pane already shows.
 */

const RUNNING = new Set(['running', 'stopping']);
/** A message the workspace has not taken is sent again, under the same id, this long after the last try. */
const RESEND_AFTER_MS = 60_000;

export function macCloudLed(deps: { client: () => CloudClient | null; changed?: (() => void) | undefined; adopt?: AdoptDeps }) {
  /** What each chat's record was last brought up to date with. */
  const seen = new Map<string, string>();
  const failed = new Map<string, number>();
  let busy: Promise<void> | null = null;

  const open = (): CloudClient => {
    const client = deps.client();
    if (!client) throw new Error('this Mac has no cloud host');
    return client;
  };
  const rowChat = (client: CloudClient, link: CloudLink) => client.state.rows?.[link.workspaceId]?.chats[link.chatId];

  /** The newest page, and older ones back to what the record already holds. False when there is none to show. */
  async function sync(client: CloudClient, threadId: string, link: CloudLink): Promise<boolean> {
    const newest = await readWorkspacePage(client, link.workspaceId, link.chatId);
    const thread = readThread(threadId);
    if (!newest || !thread) return false;
    let { messages, from } = newest.page;
    while (from > thread.messages.length) {
      const older = await readWorkspacePage(client, link.workspaceId, link.chatId, from);
      if (!older || older.page.from >= from) break;
      messages = [...older.page.messages, ...messages];
      from = older.page.from;
    }
    const latest = readThread(threadId);
    if (!latest) return false;
    const plan = rowChat(client, link)?.planMode;
    if (typeof plan === 'boolean' && plan !== link.plan) {
      patchCloudLink(threadId, { plan });
      updateThread(threadId, { planMode: plan });
      latest.planMode = plan;
    }
    let next: ThreadMessage[] = [...latest.messages.slice(0, from), ...messages];
    // What the person sent that the cloud still has queued is not in its transcript yet.
    if (rowChat(client, link)?.queued) next = [...next, ...latest.messages.slice(next.length).filter((m) => m.role === 'user')];
    const said = newest.page.status;
    const status: ThreadStatus = !newest.live ? 'idle' : said === 'running' || said === 'queued' ? 'running' : said === 'error' || said === 'stopped' ? said : 'idle';
    const lastError = newest.page.lastError;
    if (status !== latest.status || lastError !== (latest.lastError ?? null) || !isDeepStrictEqual(next, latest.messages)) {
      updateThread(threadId, { messages: next, status, lastError });
      deps.changed?.();
    }
    return true;
  }

  const runner = {
    async send(threadId: string, link: CloudLink, text: string, askedBy: AskedBy): Promise<void> {
      const client = open();
      // A question the turn waits on is answered, signed: a plain message would take it back.
      if (askedBy === 'person') {
        const ask = Object.values(client.state.rows?.[link.workspaceId]?.asks ?? {}).find((a) => a.chatId === link.chatId && !a.resolvedBy && a.content?.kind === 'question');
        if (ask && (await answerWorkspaceAsk(client, link.workspaceId, link.chatId, ask.askId, text)).view === 'applied') {
          seen.delete(threadId);
          updateThread(threadId, { status: 'running', lastError: null });
          return;
        }
      }
      // The composer's Plan mode goes with the person's own message: a plan asked for here is not acted on there.
      const planMode = askedBy === 'person' ? readThread(threadId)?.planMode : undefined;
      const done = await workspaceOp(client, link.workspaceId, 'send', { chatId: link.chatId, text, askedBy, ...(planMode === undefined ? {} : { planMode }) });
      seen.delete(threadId);
      if (done.view === 'applied') return void updateThread(threadId, { status: 'running', lastError: null });
      if (done.view === 'queued' || done.view === 'sending') return void updateThread(threadId, { status: 'idle', lastError: 'Not delivered yet. It goes when your cloud is reachable.' });
      throw new Error(done.reason ?? done.view);
    },

    /** Stops the turn the row names; a delayed Stop never ends a newer one (§18.4). */
    async stop(threadId: string, link: CloudLink): Promise<void> {
      const client = open();
      await client.catchUp();
      const turn = rowChat(client, link)?.turn;
      if (turn && RUNNING.has(turn.state)) {
        const done = await stopCloudTurn(client, link.workspaceId, link.chatId, turn.turnId);
        // Not taken: asked again on the next pass.
        if (done.view !== 'applied') return;
      }
      seen.delete(threadId);
      patchCloudLink(threadId, { stopAsked: false });
    },
  };
  setCloudTurnRunner(runner);

  async function onePass(): Promise<void> {
    const client = deps.client();
    if (!client?.role || client.hold) return;
    setCloudTurnRunner(runner);
    if (client.state.ops.some((o) => o.op.kind === 'send' && client.now() - (o.lastSentAt ?? 0) >= RESEND_AFTER_MS)) await replayOutbox(client).catch(() => undefined);
    for (const [threadId, link] of Object.entries(cloudLinks())) {
      const thread = readThread(threadId);
      if (link.stopAsked) await runner.stop(threadId, link).catch(() => undefined);
      if (!thread || thread.status === 'archived') continue;
      const row = client.state.rows?.[link.workspaceId];
      if (!row) continue;
      if (row.lifecycle === 'archived') {
        // The cloud's copy is gone: this Mac leads it now, so it needs the worktree. Not made: tried again later.
        if (Date.now() - (failed.get(threadId) ?? 0) < RESEND_AFTER_MS) continue;
        if (!(await buildCloudWorktree(threadId).then(() => true, () => false))) {
          failed.set(threadId, Date.now());
          continue;
        }
        unlinkCloudChat(threadId);
        updateThread(threadId, { status: 'idle' });
        continue;
      }
      const chat = row.chats[link.chatId];
      const sign = `${row.updatedAt}:${chat?.turn?.turnId}:${chat?.turn?.state}:${chat?.queued}`;
      if (!RUNNING.has(chat?.turn?.state ?? '') && seen.get(threadId) === sign) continue;
      if (await sync(client, threadId, link).catch(() => false)) seen.set(threadId, sign);
    }
    await adoptCloudWorkspaces(client, failed, deps.adopt);
  }

  return {
    runner,
    /** Bring the cloud-run chats up to date, and give a new cloud workspace its chat here. One at a time. */
    pass(): Promise<void> {
      return (busy ??= onePass().finally(() => (busy = null)));
    },
    stop(): void {
      setCloudTurnRunner(null);
    },
  };
}
