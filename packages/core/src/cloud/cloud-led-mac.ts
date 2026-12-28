import { isDeepStrictEqual } from 'node:util';
import { readThread, updateThread } from '../store/thread-store.js';
import type { ThreadMessage, ThreadStatus } from '../types/thread.js';
import type { CloudClient } from './client/cloud-client.js';
import { answerWorkspaceAsk, stopCloudTurn, workspaceOp } from './client/client-flows.js';
import { newOpId, replayOutbox } from './client/client-outbox.js';
import { OUTBOX_TEXT, outboxStatus } from './client/client-state.js';
import { readWorkspacePage } from './client/queue-client.js';
import { dismissCloudUnsent } from './client/unsent.js';
import { adoptCloudWorkspaces, type AdoptDeps } from './cloud-led-adopt.js';
import { withOutgoing, type CloudOutgoing } from './cloud-led-outgoing.js';
import { cloudLink, cloudLinks, noteSpendLimits, noteUnsent, patchCloudLink, setCloudTurnRunner, setOutgoing, unlinkCloudChat, type CloudLink } from './cloud-led.js';
import { buildCloudWorktree } from './cloud-led-worktree.js';
import { visibleRows } from './workspace-rows.js';
import type { SeenWorkspace } from './cli/sprites-mac.js';

/**
 * The owner Mac's half of a cloud-run chat (docs/system/self-hosted-cloud.md
 * §26.5, C2): send, Stop and the transcript page, over this Mac's enrolled
 * session. No separate view: what comes back is written into the chat's own
 * record, which the chat pane already shows.
 */

const RUNNING = new Set(['running', 'stopping']);
/** A message the workspace has not taken is sent again, under the same id, this long after the last try. */
const RESEND_AFTER_MS = 60_000;
/** On a message taken back with "Don't send". */
const CANCELLED = 'You chose not to send it.';

export function macCloudLed(deps: {
  client: () => CloudClient | null;
  changed?: (() => void) | undefined;
  adopt?: AdoptDeps;
  /** §25.3: takes back the workspaces created in the cloud while this Mac was away (born-return.ts). */
  returns?: ((client: CloudClient) => Promise<void>) | undefined;
  /** A return the host may have taken and this Mac has not finished (lead/handback-record.ts). */
  handedOver?: ((workspaceId: string, gone?: boolean) => boolean) | undefined;
  /** C11: the spend limit for workspaces made while this Mac was away; what it returns is why some are not set. */
  limit?: ((workspaces: SeenWorkspace[]) => Promise<Record<string, string> | null>) | undefined;
}) {
  /** What each chat's record was last brought up to date with. */
  const seen = new Map<string, string>();
  const failed = new Map<string, number>();
  /** Messages being sent, and chats being stopped, right now. */
  const sending = new Set<string>();
  const stopping = new Set<string>();
  const withdrawing = new Set<string>();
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
    // The record without what was typed here and is not the cloud's yet.
    const cloudOnly = (all: ThreadMessage[]) => {
      const mine = new Set(cloudLink(threadId)?.outgoing?.map((e) => e.ts));
      return all.filter((m) => !(m.role === 'user' && mine.has(m.ts)));
    };
    while (from > cloudOnly(thread.messages).length) {
      const older = await readWorkspacePage(client, link.workspaceId, link.chatId, from);
      if (!older || older.page.from >= from) break;
      messages = [...older.page.messages, ...messages];
      from = older.page.from;
    }
    const latest = readThread(threadId);
    // Given back to this Mac (born-return.ts) while the pages were read: the record is no longer the cloud's to write.
    const still = cloudLink(threadId);
    if (!latest || still?.workspaceId !== link.workspaceId || still.chatId !== link.chatId) return false;
    // Nor while the host may have taken it back: a stopped copy's saved page would undo what the return set. A turn
    // running there means it was not taken.
    if (!RUNNING.has(rowChat(client, link)?.turn?.state ?? '') && deps.handedOver?.(link.workspaceId)) return false;
    const plan = rowChat(client, link)?.planMode;
    if (typeof plan === 'boolean' && plan !== link.plan) {
      patchCloudLink(threadId, { plan });
      updateThread(threadId, { planMode: plan });
      latest.planMode = plan;
    }
    const held = cloudLink(threadId)?.outgoing ?? [];
    const { messages: next, arrived } = withOutgoing([...cloudOnly(latest.messages).slice(0, from), ...messages], held);
    for (const opId of arrived) setOutgoing(threadId, opId, null);
    const said = newest.page.status;
    let status: ThreadStatus = !newest.live ? 'idle' : said === 'running' || said === 'queued' ? 'running' : said === 'error' || said === 'stopped' ? said : 'idle';
    // A message on its way, or queued there, is a turn about to start: it can be stopped.
    const there = rowChat(client, link);
    const onItsWay = held.some((e) => !arrived.includes(e.opId) && (e.state === 'sending' || (e.state === 'sent' && !e.answer && Boolean(there?.queued || RUNNING.has(there?.turn?.state ?? '')))));
    if (onItsWay) status = 'running';
    const lastError = newest.page.lastError;
    if (status !== latest.status || lastError !== (latest.lastError ?? null) || !isDeepStrictEqual(next, latest.messages)) {
      updateThread(threadId, { messages: next, status, lastError });
      deps.changed?.();
    }
    return true;
  }

  const fail = (threadId: string, opId: string, why: string) => setOutgoing(threadId, opId, { state: 'failed', why });

  async function deliver(client: CloudClient, threadId: string, link: CloudLink, entry: CloudOutgoing): Promise<void> {
    const person = entry.askedBy === 'person';
    let { opId } = entry;
    // A question the turn waits on is answered, signed: a plain message would take it back.
    const ask = person
      ? Object.values(client.state.rows?.[link.workspaceId]?.asks ?? {}).find((a) => a.chatId === link.chatId && !a.resolvedBy && a.content?.kind === 'question')
      : undefined;
    if (ask) {
      setOutgoing(threadId, opId, { answer: true });
      const done = await answerWorkspaceAsk(client, link.workspaceId, link.chatId, ask.askId, entry.text, { opId });
      seen.delete(threadId);
      if (done.view === 'applied') {
        setOutgoing(threadId, opId, { state: 'sent' });
        return void updateThread(threadId, { status: 'running', lastError: null });
      }
      // Saved, and sent when the cloud is reachable: by this one path, never also as a message.
      if (done.view === 'queued' || done.view === 'sending') return wait(threadId, opId);
      // Refused (another device answered first): what was typed goes as a message.
      const again = newOpId();
      sending.add(again);
      setOutgoing(threadId, opId, { opId: again, answer: false });
      opId = again;
    }
    // Stopped or taken back before it left: it never does.
    if (cloudLink(threadId)?.stop?.cancel.includes(opId)) return fail(threadId, opId, 'Stopped before it was delivered');
    if (cloudLink(threadId)?.drop?.includes(opId)) return fail(threadId, opId, CANCELLED);
    // The composer's Plan mode goes with the person's own message: a plan asked for here is not acted on there.
    const planMode = person ? readThread(threadId)?.planMode : undefined;
    const done = await workspaceOp(client, link.workspaceId, 'send', { chatId: link.chatId, text: entry.text, askedBy: entry.askedBy, ...(planMode === undefined ? {} : { planMode }) }, { opId });
    seen.delete(threadId);
    if (done.view === 'applied') {
      setOutgoing(threadId, opId, { state: 'sent' });
      return void updateThread(threadId, { status: 'running', lastError: null });
    }
    // Cancelled while it was on its way, and reported: the send's own reply does not relabel it.
    if (cloudLink(threadId)?.outgoing?.some((e) => e.opId === opId && e.state === 'failed')) return;
    if (done.view === 'queued' || done.view === 'sending') return wait(threadId, opId);
    throw new Error(done.reason ?? done.view);
  }

  function wait(threadId: string, opId: string): void {
    setOutgoing(threadId, opId, { state: 'waiting' });
    updateThread(threadId, { status: 'idle', lastError: null });
  }

  /** Drop what has not left this Mac, saying `why`. Returns the ids the workspace must be asked about. */
  function takeBack(client: CloudClient, threadId: string, ids: string[], why: string): string[] {
    return ids.filter((opId) => {
      const op = client.state.ops.find((o) => o.op.opId === opId);
      if (!op) return true;
      client.state.ops = client.state.ops.filter((o) => o !== op);
      client.save();
      if (op.transmitted || sending.has(opId)) return true;
      fail(threadId, opId, why);
      return false;
    });
  }

  /**
   * One pass at "Don't send". Only those messages: no turn is named, so the
   * workspace takes them from its queue, or refuses them when they arrive.
   */
  async function withdraw(client: CloudClient, threadId: string, link: CloudLink): Promise<void> {
    const asked = cloudLink(threadId)?.drop;
    if (!asked?.length) return;
    const remote = takeBack(client, threadId, asked, CANCELLED);
    if (remote.length > 0) {
      const done = await stopCloudTurn(client, link.workspaceId, link.chatId, '', { about: { sends: [], cancel: remote } });
      if (done.view === 'unreachable') return;
      seen.delete(threadId);
      if (done.view === 'refused') updateThread(threadId, { lastError: `Your cloud did not cancel the message: ${done.reason}.` });
      else {
        const cancelled = new Set(Array.isArray(done.outcome?.cancelled) ? (done.outcome.cancelled as string[]) : []);
        // Not cancelled: its turn took it first.
        for (const opId of remote) if (cancelled.has(opId)) fail(threadId, opId, CANCELLED);
        else setOutgoing(threadId, opId, { state: 'sent' });
      }
    }
    const left = cloudLink(threadId)?.drop?.filter((id) => !asked.includes(id));
    patchCloudLink(threadId, { drop: left?.length ? left : undefined });
  }

  /**
   * One pass at a Stop. What has not left this Mac is dropped here; the rest the
   * workspace decides (workspace/stop-op.ts). False: asked again next pass.
   */
  async function halt(client: CloudClient, threadId: string, link: CloudLink): Promise<void> {
    const asked = cloudLink(threadId)?.stop;
    if (!asked) return;
    // First, and before anything can reconnect and send it.
    const remote = takeBack(client, threadId, asked.cancel, 'Stopped before it was delivered');
    await client.catchUp();
    const there = rowChat(client, link);
    const running = there?.turn && RUNNING.has(there.turn.state) ? there.turn.turnId : undefined;
    const about = remote.length > 0 || asked.sent.length > 0;
    // The turn seen now, once: a retry never aims at a newer one. With none seen, the messages say which.
    let turnId = asked.turnId;
    if (turnId === undefined) turnId = running ?? (about ? null : undefined);
    const rest = () => {
      const now = cloudLink(threadId)?.stop;
      const cancel = now?.cancel.filter((id) => !asked.cancel.includes(id)) ?? [];
      const sent = now?.sent.filter((id) => !asked.sent.includes(id)) ?? [];
      patchCloudLink(threadId, { stop: cancel.length || sent.length ? { cancel, sent } : undefined });
    };
    if (!turnId && !about) {
      // Queued there with no turn yet: stopped once it shows.
      if (there?.queued) return;
      seen.delete(threadId);
      return rest();
    }
    patchCloudLink(threadId, { stop: { cancel: remote, sent: asked.sent, ...(turnId === undefined ? {} : { turnId }) } });
    const done = await stopCloudTurn(client, link.workspaceId, link.chatId, turnId ?? '', { about: { sends: asked.sent, cancel: remote } });
    if (done.view === 'unreachable') return;
    seen.delete(threadId);
    if (done.view === 'refused') {
      patchCloudLink(threadId, { stop: undefined });
      return void updateThread(threadId, { lastError: `Your cloud did not take the Stop: ${done.reason}.` });
    }
    const cancelled = new Set(Array.isArray(done.outcome?.cancelled) ? (done.outcome.cancelled as string[]) : []);
    for (const opId of [...remote, ...asked.sent]) {
      if (cancelled.has(opId)) fail(threadId, opId, 'Stopped before it ran');
      // Not cancelled: its turn took it before the Stop arrived.
      else if (remote.includes(opId)) setOutgoing(threadId, opId, { state: 'sent' });
    }
    rest();
  }

  const runner = {
    dismiss: (workspaceId: string): Promise<void> => dismissCloudUnsent(open(), workspaceId),

    async send(threadId: string, link: CloudLink, entry: CloudOutgoing): Promise<void> {
      sending.add(entry.opId);
      try {
        await deliver(open(), threadId, link, entry);
      } finally {
        sending.delete(entry.opId);
      }
    },

    /** Stops the turn the Stop is about; a delayed one never ends a newer turn (§18.4). */
    async stop(threadId: string, link: CloudLink): Promise<void> {
      if (stopping.has(threadId)) return;
      stopping.add(threadId);
      try {
        await halt(open(), threadId, link);
      } finally {
        stopping.delete(threadId);
      }
    },

    async withdraw(threadId: string, link: CloudLink): Promise<void> {
      if (withdrawing.has(threadId)) return;
      withdrawing.add(threadId);
      try {
        await withdraw(open(), threadId, link);
      } finally {
        withdrawing.delete(threadId);
      }
    },
  };
  setCloudTurnRunner(runner);

  /** What became of the messages that were waiting. */
  function settle(client: CloudClient, threadId: string): void {
    for (const entry of cloudLink(threadId)?.outgoing ?? []) {
      if ((entry.state !== 'waiting' && entry.state !== 'sending') || sending.has(entry.opId)) continue;
      // A cancelled one is the Stop's, or "Don't send"'s, to report.
      if (cloudLink(threadId)?.stop?.cancel.includes(entry.opId) || cloudLink(threadId)?.drop?.includes(entry.opId)) continue;
      const view = outboxStatus(client.state, entry.opId, client.now(), client.hostKey ?? client.state.pinnedHostKey);
      if (view === 'applied') setOutgoing(threadId, entry.opId, { state: 'sent' });
      else if (view === 'queued' || view === 'sending') {
        if (entry.state !== 'waiting') setOutgoing(threadId, entry.opId, { state: 'waiting' });
      } else {
        const note = client.state.opsDone.find((d) => d.opId === entry.opId)?.note;
        fail(threadId, entry.opId, view === 'none' ? 'It was not sent' : (note ?? OUTBOX_TEXT[view]));
      }
    }
  }

  async function onePass(): Promise<void> {
    const client = deps.client();
    if (!client?.role || client.hold) return;
    setCloudTurnRunner(runner);
    // Stops and cancels first: what they cancel must not be among what is sent again.
    for (const [threadId, link] of Object.entries(cloudLinks())) {
      if (link.drop) await runner.withdraw(threadId, link).catch(() => undefined);
      if (link.stop) await runner.stop(threadId, link).catch(() => undefined);
    }
    const due = (o: { op: { kind: string }; lastSentAt: number | null }) => (o.op.kind === 'send' || o.op.kind === 'answer' || o.op.kind === 'unsent-dismiss') && client.now() - (o.lastSentAt ?? 0) >= RESEND_AFTER_MS;
    if (client.state.ops.some(due)) await replayOutbox(client).catch(() => undefined);
    for (const [threadId, link] of Object.entries(cloudLinks())) {
      settle(client, threadId);
      const thread = readThread(threadId);
      const row = client.state.rows?.[link.workspaceId];
      // Removed, or put to other use, with this Mac not having heard the return was recorded: the saved return
      // finishes it, so nothing here may unlink it first.
      if (row && (row.lifecycle === 'archived' || !row.forMac) && deps.handedOver?.(link.workspaceId, true)) continue;
      if (!thread || thread.status === 'archived' || !row) continue;
      const lost = row.unsent?.[link.chatId];
      noteUnsent(threadId, lost, Boolean(row.chats[link.chatId]));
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
      // The workspace never had this chat: there is no page to read.
      if (lost && !chat) continue;
      const mine = cloudLink(threadId)?.outgoing?.map((e) => `${e.opId}=${e.state}`).join() ?? '';
      const sign = `${row.updatedAt}:${chat?.turn?.turnId}:${chat?.turn?.state}:${chat?.queued}:${mine}`;
      if (!RUNNING.has(chat?.turn?.state ?? '') && seen.get(threadId) === sign) continue;
      if (await sync(client, threadId, link).catch(() => false)) seen.set(threadId, sign);
    }
    const live = visibleRows(client.state.rows ?? {})
      .filter((r) => r.lifecycle === 'live')
      .map((r) => ({ workspaceId: r.workspaceId, machineId: r.machineId, creating: r.machine === 'creating' }));
    // The spend limit first: it must not wait on a worktree. A failure is shown, and tried again on a later pass.
    const notes = live.length ? await deps.limit?.(live) : null;
    if (notes) noteSpendLimits(notes);
    await adoptCloudWorkspaces(client, failed, deps.adopt);
    await deps.returns?.(client);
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
