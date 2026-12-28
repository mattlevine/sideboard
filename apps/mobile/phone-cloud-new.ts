import type { CloudClient } from '../../packages/core/src/cloud/client/cloud-client';
import { createCloudWorkspace, workspaceOp } from '../../packages/core/src/cloud/client/client-flows';
import { readMirrorList } from '../../packages/core/src/cloud/client/mirror-client';
import { newOpId, RestrictedError } from '../../packages/core/src/cloud/client/client-outbox';
import { OP_RETRY_MS } from '../../packages/core/src/cloud/client/client-state';
import type { CloudHarnessId } from '../../packages/core/src/cloud/harnesses';
import type { PhoneMirrorCache } from './phone-cloud-mirror';
import { known } from './phone-cloud-why';

/**
 * What the phone makes with the Mac off (docs/system/self-hosted-cloud.md §25.7,
 * C11, §26.6): a workspace or an orchestration chat on the cloud host, then the
 * person's first message. The create carries the message, for the host to send;
 * the phone sends it too, once the create returns. Every id is made and saved
 * before anything is sent, so both sends, and every retry after the app was
 * closed, are one operation the workspace takes once.
 *
 * The cloud takes work only while the Mac is off, so the create goes only with a
 * session open and a list just read that says so. Nothing else sends it: not the
 * outbox's replay, which would run it after the Mac was back.
 */

export type PhoneNewChat = {
  chatId: string;
  createOpId: string;
  sendOpId: string;
  /** An orchestration chat: no project, `projectId`, `project`, `repo` and `branch` are empty. */
  kind?: 'orchestration';
  projectId: string;
  project: string;
  repo: string;
  /** Empty: the repo's default branch. */
  branch: string;
  harness: CloudHarnessId;
  text: string;
  at: number;
  /** The create has gone out at least once, so the host may have it. */
  asked?: true;
  /** Why it did not start: shown until dismissed. */
  failed?: string;
  /** `failed` is not certain: the host may have it all the same. */
  unsure?: true;
  /** Why the last try to send it did not go: it is tried again. */
  waiting?: string;
};

export type PhoneNewChatInput = Pick<PhoneNewChat, 'kind' | 'projectId' | 'project' | 'repo' | 'branch' | 'harness' | 'text'>;

/** A host without it answers only "malformed create": say what to do instead. */
export const NO_CLOUD_ORCHESTRATION = 'your cloud host can’t start orchestration chats yet. Update your cloud from your Mac';

export const MAC_IS_ON = 'your Mac is on, so your cloud did not start it. Connect to your Mac and start it there';
export const MAC_ON_UNCONFIRMED = 'Not confirmed: your Mac is on, so this phone stopped asking. Look in the list before you start it again.';
export const CANCELLED_SENT = 'Cancelled on this phone. Your cloud may already have it: look in the list before you start it again.';

const titleOf = (text: string) => text.trim().split('\n')[0]!.slice(0, 60);

/** The host has answered this create already, so asking again makes nothing new. */
async function hostAnswered(client: CloudClient, opId: string): Promise<boolean> {
  const reply = await client.request({ type: 'op-status', ops: [{ opId, owner: 'host' }] }, ['op-status', 'held']);
  if (reply.type === 'held') return false;
  return (reply.results as { opId: string; state: string }[]).some((r) => r.opId === opId && (r.state === 'applied' || r.state === 'refused'));
}

/** One step further for each chat still starting: ask for its workspace, then send its message. */
async function drive(client: CloudClient, mirror: PhoneMirrorCache): Promise<void> {
  const answered = (opId: string) => client.state.opsDone.find((o) => o.opId === opId);
  const queued = (opId: string) => client.state.ops.some((o) => o.op.opId === opId);
  const withdraw = (...opIds: string[]) => {
    client.state.ops = client.state.ops.filter((o) => !opIds.includes(o.op.opId));
    client.save();
  };
  /** Still wanted: not cancelled while this pass was waiting. */
  const current = (chatId: string) => mirror.starting().some((e) => e.chatId === chatId && !e.failed);
  const patch = (chatId: string, change: Partial<PhoneNewChat>) => mirror.updateStarting((now) => now.map((e) => (e.chatId === chatId && !e.failed ? { ...e, ...change } : e)));
  const without = (chatId: string) => mirror.updateStarting((now) => now.filter((e) => e.chatId !== chatId));
  const fail = (chatId: string, why: string, unsure?: boolean) => patch(chatId, { failed: why, ...(unsure ? { unsure: true as const } : {}) });
  /** The cloud has listed the chat, archived since or not. */
  const inRows = (chatId: string) => Object.values(client.state.rows ?? {}).some((r) => r.chats?.[chatId] || r.unsent?.[chatId]);
  for (const entry of mirror.starting()) {
    // One not known to have failed is over once listed. Kept, it would be back when that workspace is archived.
    if (entry.unsure && inRows(entry.chatId)) await without(entry.chatId);
    if (!current(entry.chatId)) continue;
    const { chatId, createOpId, sendOpId, kind, projectId, repo, branch, harness, text } = entry;
    let waiting: string | undefined;
    try {
      // The host gave up on the message and says so in Needs you and the chat: that notice is the one.
      if (Object.values(client.state.rows ?? {}).some((r) => r.unsent?.[chatId])) {
        await without(chatId);
        continue;
      }
      // Too old to send, as the host holds it too: never run late without the person asking.
      if (Date.now() - entry.at >= OP_RETRY_MS && answered(sendOpId)?.view !== 'applied') {
        withdraw(createOpId, sendOpId);
        await fail(chatId, 'it waited more than 7 days');
        continue;
      }
      if (!answered(createOpId)) {
        // Only with a session, so what the host says of the Mac is so now. Until then the row says why it waits.
        if (!client.role || !client.hostOnline || client.restricted) continue;
        const list = await readMirrorList(client);
        if (list.macOnline && !(entry.asked && (await hostAnswered(client, createOpId)))) {
          withdraw(createOpId);
          await (entry.asked ? fail(chatId, MAC_ON_UNCONFIRMED, true) : fail(chatId, MAC_IS_ON));
          continue;
        }
        if (kind === 'orchestration' && !entry.asked && !list.orchestration) {
          await fail(chatId, NO_CLOUD_ORCHESTRATION);
          continue;
        }
        // Saved before it goes: a phone closed now must know the host may have it.
        await patch(chatId, { asked: true });
        if (!current(chatId)) continue;
        const what = kind === 'orchestration' ? { kind, project: '', repo: '', branch: '' } : { project: '', projectId, repo, branch };
        // The message goes with it, so the host has it even if the app closes before the create returns.
        await createCloudWorkspace(client, { ...what, harness, title: titleOf(text), askedBy: 'person', first: { chatId, opId: sendOpId, text, title: titleOf(text) } }, { opId: createOpId, byCaller: true, ...(mirror.createWaitMs ? { timeoutMs: mirror.createWaitMs } : {}) });
        // Never written to a session: the host cannot have it.
        if (client.state.ops.some((o) => o.op.opId === createOpId && !o.transmitted)) await patch(chatId, { asked: undefined });
      }
      const made = answered(createOpId);
      if (!made || !current(chatId)) continue;
      const workspaceId = made.outcome?.workspaceId;
      if (made.view !== 'applied' || typeof workspaceId !== 'string') {
        await fail(chatId, made.note ?? 'your cloud did not confirm it');
        continue;
      }
      if (!answered(sendOpId) && !queued(sendOpId))
        await workspaceOp(client, workspaceId, 'send', { chatId, text, title: titleOf(text), askedBy: 'person' }, { opId: sendOpId });
      const sent = answered(sendOpId);
      if (sent?.view === 'applied') await without(chatId);
      else if (sent) await fail(chatId, sent.note ?? 'the message was not confirmed');
    } catch (err) {
      // The outbox may hold it (a session that dropped): the next pass goes on. An audit break is said by the session.
      const message = err instanceof Error ? err.message : String(err);
      if (!(err instanceof RestrictedError)) waiting = known(message) ?? message;
    }
    if (mirror.starting().some((e) => e.chatId === chatId && e.waiting !== waiting))
      await mirror.updateStarting((now) => now.map((e) => (e.chatId === chatId ? { ...e, waiting } : e)));
  }
}

const running = new WeakMap<PhoneMirrorCache, Promise<void>>();

/** One pass at a time: a second would ask for the same operation twice. */
export function driveNewChats(client: CloudClient, mirror: PhoneMirrorCache): Promise<void> {
  const busy = running.get(mirror);
  if (busy) return busy;
  const pass = drive(client, mirror).finally(() => running.delete(mirror));
  running.set(mirror, pass);
  return pass;
}

export function phoneNewActions(session: {
  /** Drop these from the saved outbox. */
  withdraw(opIds: string[]): void;
  hydrate(): Promise<void>;
  openSession(relayUrl: string, sessionTokens: string[]): Promise<CloudClient | null>;
  clientFor(relayUrl: string, sessionTokens: string[]): CloudClient;
  live(): CloudClient | null;
  mirror: PhoneMirrorCache;
}) {
  const { hydrate, openSession, clientFor, live, mirror, withdraw } = session;
  return {
    /**
     * Saved, then asked for. Returns as soon as it is saved: a create takes
     * a while, and one the host cannot be reached for goes later.
     */
    async startChat(relayUrl: string, sessionTokens: string[], input: PhoneNewChatInput): Promise<{ chatId: string }> {
      await hydrate();
      const entry: PhoneNewChat = { ...input, text: input.text.trim(), branch: input.branch.trim(), chatId: newOpId(), createOpId: newOpId(), sendOpId: newOpId(), at: Date.now() };
      await mirror.updateStarting((now) => [...now, entry]);
      void (async () => {
        const client = live() ?? (await openSession(relayUrl, sessionTokens).catch(() => null)) ?? clientFor(relayUrl, sessionTokens);
        // After a pass already under way, which may have read the list without this one.
        await running.get(mirror);
        await driveNewChats(client, mirror);
      })().catch(() => undefined);
      return { chatId: entry.chatId };
    },

    /**
     * The person gave up on one still waiting. Never sent: it is gone, and
     * nothing will send it. Sent already: the host may have it, and the row
     * says so until dismissed.
     */
    async cancelNewChat(chatId: string): Promise<void> {
      await hydrate();
      const entry = mirror.starting().find((e) => e.chatId === chatId && !e.failed);
      if (!entry) return;
      withdraw([entry.createOpId, entry.sendOpId]);
      await mirror.updateStarting((now) =>
        entry.asked ? now.map((e) => (e.chatId === chatId ? { ...e, failed: CANCELLED_SENT, unsure: true as const } : e)) : now.filter((e) => e.chatId !== chatId),
      );
    },

    /** The person has read why one did not start. */
    async dismissNewChat(chatId: string): Promise<void> {
      await hydrate();
      await mirror.updateStarting((now) => now.filter((e) => e.chatId !== chatId));
    },
  };
}
