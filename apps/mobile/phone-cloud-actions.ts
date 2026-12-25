import { readAssistants, revokeConnector, type CloudAssistantsView } from '../../packages/core/src/cloud/client/assistants';
import type { CloudClient } from '../../packages/core/src/cloud/client/cloud-client';
import { answerWorkspaceAsk, revokeSecret, workspaceOp } from '../../packages/core/src/cloud/client/client-flows';
import { replayOutbox } from '../../packages/core/src/cloud/client/client-outbox';
import { REVOKE_STATE_TEXT } from '../../packages/core/src/cloud/client/client-state';
import { queueForMac, readQueue, readWorkspacePage } from '../../packages/core/src/cloud/client/queue-client';
import type { MirrorTranscript } from '../../packages/core/src/cloud/mirror-wire';
import type { QueuedItem } from '../../packages/core/src/cloud/queued-wire';
import type { CloudRow } from '../../packages/core/src/cloud/workspace-rows';
import type { CloudClientState } from '../../packages/core/src/cloud/client/client-state';
import { phoneReplayDue, type PhoneChatRef } from './phone-cloud-chat';
import type { PhoneMirrorCache } from './phone-cloud-mirror';

/** What the phone asks its cloud host for on a tap, on top of the session phone-cloud-core.ts keeps. */
export function phoneCloudActions(session: {
  hydrate(): Promise<void>;
  openSession(relayUrl: string, sessionTokens: string[]): Promise<CloudClient | null>;
  clientFor(relayUrl: string, sessionTokens: string[]): CloudClient;
}) {
  const { hydrate, openSession, clientFor } = session;
  return {
    /** The secrets on the host, by name. */
    async secrets(relayUrl: string, sessionTokens: string[]): Promise<{ id: string; name: string; version: number }[]> {
      await hydrate();
      const client = await openSession(relayUrl, sessionTokens);
      if (!client) return [];
      const status = await client.request({ type: 'status' }, ['status']);
      return Array.isArray(status.secrets) ? (status.secrets as { id: string; name: string; version: number }[]) : [];
    },

    /** Revoke from the phone: one of the three states, never merged. */
    async revoke(relayUrl: string, sessionTokens: string[], id: string, version: number): Promise<string> {
      await hydrate();
      const result = await revokeSecret(clientFor(relayUrl, sessionTokens), id, version);
      return REVOKE_STATE_TEXT[result.state];
    },

    /** S3b: the assistants connected to the cloud host (Settings → Cloud → Assistants), names and hosts only. */
    async assistants(relayUrl: string, sessionTokens: string[]): Promise<CloudAssistantsView | null> {
      await hydrate();
      const client = clientFor(relayUrl, sessionTokens);
      if (!client.role) await client.resume();
      return readAssistants(client).catch(() => null);
    },

    /** S3b: revoke an assistant from the phone (a `revoke-connector` entry): one of the three states, never merged. */
    async revokeAssistant(relayUrl: string, sessionTokens: string[], grantId: string): Promise<string> {
      await hydrate();
      const result = await revokeConnector(clientFor(relayUrl, sessionTokens), grantId);
      return REVOKE_STATE_TEXT[result.state];
    },
  };
}

/** Reading a mirrored chat (F12): from the host when connected, else the page saved here. */
export function phoneMirrorActions(session: {
  hydrate(): Promise<void>;
  openSession(relayUrl: string, sessionTokens: string[]): Promise<CloudClient | null>;
  live(): CloudClient | null;
  mirror: PhoneMirrorCache;
}) {
  const { hydrate, openSession, live, mirror } = session;
  return {
    /** The newest page saved on this phone, or null: shown at once, before the host answers. */
    async savedChat(chatId: string): Promise<MirrorTranscript | null> {
      await hydrate();
      return mirror.cached(chatId);
    },

    /** One page from the host's copy (`before`: older). Null when the chat is no longer mirrored. Rejects when not reachable. */
    async readChat(relayUrl: string, sessionTokens: string[], chatId: string, before?: number): Promise<MirrorTranscript | null> {
      await hydrate();
      const client = live() ?? (await openSession(relayUrl, sessionTokens));
      if (!client) throw new Error('This phone is not on your cloud host.');
      return mirror.read(client, chatId, before);
    },
  };
}

/** A page of an opened chat. `live` false: a cloud chat's machine is stopped, and this is the last copy, from `at`. */
export type PhoneChatPage = { messages: MirrorTranscript['messages']; from: number; status: MirrorTranscript['status']; live: boolean; at?: number };

/** What beside its messages a chat's screen shows: what is on its way, and a cloud workspace's row. */
export type PhoneChatExtras = { queue: QueuedItem[]; state: Pick<CloudClientState, 'ops'>; row?: CloudRow };

export type PhoneSent = { view: 'sent' | 'queued' | 'refused'; reason?: string };

const NOT_REACHABLE = 'Your cloud host is not reachable.';

/** Send what was saved and never confirmed, under the same ids. */
export async function replayIfDue(client: CloudClient): Promise<void> {
  if (phoneReplayDue(client.state)) await replayOutbox(client);
}

/** Reading, sending, stopping and answering from an opened chat (C10). */
export function phoneChatActions(session: {
  hydrate(): Promise<void>;
  openSession(relayUrl: string, sessionTokens: string[]): Promise<CloudClient | null>;
  clientFor(relayUrl: string, sessionTokens: string[]): CloudClient;
  live(): CloudClient | null;
  mirror: PhoneMirrorCache;
  saved(): CloudClientState;
}) {
  const { hydrate, openSession, clientFor, live, mirror, saved } = session;

  /** The open session, or the client as saved, which keeps what is sent until it can go. */
  async function reach(relayUrl: string, sessionTokens: string[]): Promise<{ client: CloudClient; open: boolean }> {
    await hydrate();
    const now = live() ?? (await openSession(relayUrl, sessionTokens).catch(() => null));
    const client = now ?? clientFor(relayUrl, sessionTokens);
    return { client, open: Boolean(client.role && client.hostOnline) };
  }

  const sent = (done: { view: string; reason?: string }): PhoneSent =>
    done.view === 'applied' || done.view === 'sent' ? { view: 'sent' } : done.view === 'queued' || done.view === 'sending' ? { view: 'queued' } : { view: 'refused', reason: done.reason ?? done.view };

  return {
    /** Null when the chat is no longer there. Wakes nothing. Rejects when the host is not reachable. */
    async chatPage(relayUrl: string, sessionTokens: string[], ref: PhoneChatRef, before?: number): Promise<PhoneChatPage | null> {
      const { client, open } = await reach(relayUrl, sessionTokens);
      if (!open) throw new Error(NOT_REACHABLE);
      if (ref.kind === 'mac') {
        const page = await mirror.read(client, ref.chatId, before);
        return page && { messages: page.messages, from: page.from, status: page.status, live: true };
      }
      const read = await readWorkspacePage(client, ref.workspaceId, ref.chatId, before);
      return read && { messages: read.page.messages, from: read.page.from, status: read.page.status, live: read.live, at: read.at };
    },

    async chatExtras(ref: PhoneChatRef): Promise<PhoneChatExtras> {
      await hydrate();
      const client = live();
      const queue = client && ref.kind === 'mac' ? await readQueue(client).catch(() => []) : [];
      const state = client?.state ?? saved();
      return { queue, state: { ops: state.ops ?? [] }, ...(ref.kind === 'cloud' ? { row: state.rows?.[ref.workspaceId] } : {}) };
    },

    /**
     * `ask`: the question a Mac chat's answer is for. With no session open the
     * message is saved and `queued` at once, not after a connection times out:
     * opening the session then sends it, under the same id.
     */
    async sendToChat(relayUrl: string, sessionTokens: string[], ref: PhoneChatRef, text: string, ask?: string): Promise<PhoneSent> {
      await hydrate();
      const now = live();
      const client = now ?? clientFor(relayUrl, sessionTokens);
      const result =
        ref.kind === 'mac'
          ? await queueForMac(client, { chatId: ref.chatId, text, ...(ask ? { ask } : {}) })
          : await workspaceOp(client, ref.workspaceId, 'send', { chatId: ref.chatId, text });
      if (!now) void openSession(relayUrl, sessionTokens).catch(() => undefined);
      return sent(result);
    },

    /** Stop a cloud chat's turn. Not saved for later: a stopped machine has nothing running. */
    async stopChat(relayUrl: string, sessionTokens: string[], workspaceId: string, chatId: string, turnId: string): Promise<PhoneSent> {
      const { client, open } = await reach(relayUrl, sessionTokens);
      if (!open) return { view: 'refused', reason: NOT_REACHABLE };
      return sent(await workspaceOp(client, workspaceId, 'stop', { chatId, turnId, wake: false }));
    },

    async answerChat(relayUrl: string, sessionTokens: string[], workspaceId: string, chatId: string, askId: string, answer: string): Promise<PhoneSent> {
      const { client, open } = await reach(relayUrl, sessionTokens);
      if (!open) return { view: 'refused', reason: NOT_REACHABLE };
      return sent(await answerWorkspaceAsk(client, workspaceId, chatId, askId, answer));
    },
  };
}
