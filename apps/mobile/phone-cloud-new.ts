import type { CloudClient } from '../../packages/core/src/cloud/client/cloud-client';
import { createCloudWorkspace, workspaceOp } from '../../packages/core/src/cloud/client/client-flows';
import { newOpId } from '../../packages/core/src/cloud/client/client-outbox';
import type { CloudHarnessId } from '../../packages/core/src/cloud/harnesses';
import type { PhoneMirrorCache } from './phone-cloud-mirror';

/**
 * A new chat from the phone, with the Mac off (docs/system/self-hosted-cloud.md
 * §25.7, C11): a cloud workspace, then the person's first message. The create
 * carries the message, for the host to send; the phone sends it too, once the
 * create returns. Every id is made and saved before anything is sent, so both
 * sends, and every retry after the app was closed, are one operation the
 * workspace takes once.
 */

export type PhoneNewChat = {
  chatId: string;
  createOpId: string;
  sendOpId: string;
  projectId: string;
  project: string;
  repo: string;
  /** Empty: the repo's default branch. */
  branch: string;
  harness: CloudHarnessId;
  text: string;
  at: number;
  /** Why it did not start: shown until dismissed. */
  failed?: string;
};

export type PhoneNewChatInput = Pick<PhoneNewChat, 'projectId' | 'project' | 'repo' | 'branch' | 'harness' | 'text'>;

const titleOf = (text: string) => text.trim().split('\n')[0]!.slice(0, 60);

/** One step further for each chat still starting: ask for its workspace, then send its message. */
async function drive(client: CloudClient, mirror: PhoneMirrorCache): Promise<void> {
  const answered = (opId: string) => client.state.opsDone.find((o) => o.opId === opId);
  /** Already in the outbox: replaying it is the outbox's work. */
  const queued = (opId: string) => client.state.ops.some((o) => o.op.opId === opId);
  const without = (chatId: string) => mirror.updateStarting((now) => now.filter((e) => e.chatId !== chatId));
  const fail = (chatId: string, why: string) => mirror.updateStarting((now) => now.map((e) => (e.chatId === chatId ? { ...e, failed: why } : e)));
  for (const entry of mirror.starting()) {
    if (entry.failed) continue;
    const { chatId, createOpId, sendOpId, projectId, repo, branch, harness, text } = entry;
    try {
      if (!answered(createOpId) && !queued(createOpId))
        // The message goes with it, so the host has it even if the app closes before the create returns.
        await createCloudWorkspace(client, { project: '', projectId, repo, branch, harness, title: titleOf(text), askedBy: 'person', first: { chatId, opId: sendOpId, text, title: titleOf(text) } }, { opId: createOpId });
      const made = answered(createOpId);
      if (!made) continue;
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
    } catch {
      // The outbox may hold it (a session that dropped): the next pass goes on.
    }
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
  hydrate(): Promise<void>;
  openSession(relayUrl: string, sessionTokens: string[]): Promise<CloudClient | null>;
  clientFor(relayUrl: string, sessionTokens: string[]): CloudClient;
  live(): CloudClient | null;
  mirror: PhoneMirrorCache;
}) {
  const { hydrate, openSession, clientFor, live, mirror } = session;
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

    /** The person has read why one did not start. */
    async dismissNewChat(chatId: string): Promise<void> {
      await hydrate();
      await mirror.updateStarting((now) => now.filter((e) => e.chatId !== chatId));
    },
  };
}
