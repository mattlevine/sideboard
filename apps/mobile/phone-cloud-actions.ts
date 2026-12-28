import { readAssistants, revokeConnector, type CloudAssistantsView } from '../../packages/core/src/cloud/client/assistants';
import { dismissCloudUnsent, dropGivenUpSends } from '../../packages/core/src/cloud/client/unsent';
import type { TurnAnswer } from '../../packages/core/src/cloud/turn-ask';
import type { CloudClient } from '../../packages/core/src/cloud/client/cloud-client';
import { answerWorkspaceAsk, revokeKills, revokeSecret, stopCloudTurn, workspaceOp } from '../../packages/core/src/cloud/client/client-flows';
import { newOpId, replayOutbox } from '../../packages/core/src/cloud/client/client-outbox';
import { REVOKE_STATE_TEXT, revokeKillsText } from '../../packages/core/src/cloud/client/client-state';
import { queueForMac, readQueue, readWorkspacePage } from '../../packages/core/src/cloud/client/queue-client';
import type { MirrorTranscript } from '../../packages/core/src/cloud/mirror-wire';
import type { QueuedItem } from '../../packages/core/src/cloud/queued-wire';
import type { CloudRow } from '../../packages/core/src/cloud/workspace-rows';
import type { CloudClientState } from '../../packages/core/src/cloud/client/client-state';
import { phoneReplayDue, phoneSends, phoneSendsShown, phoneStopNote, type PhoneChatRef, type PhoneSend } from './phone-cloud-chat';
import type { PhoneMirrorCache } from './phone-cloud-mirror';
import { driveNewChats, phoneNewActions } from './phone-cloud-new';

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

    /** Asked after a Revoke: the workspaces stopped for not answering it, once known; '' when all answered. */
    async revokeNote(relayUrl: string, sessionTokens: string[], id: string, version: number): Promise<string> {
      const client = clientFor(relayUrl, sessionTokens);
      return client.role ? revokeKillsText(await revokeKills(client, id, version)) : '';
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
export type PhoneChatExtras = { queue: QueuedItem[]; state: Pick<CloudClientState, 'ops' | 'opsDone'>; sends: PhoneSend[]; row?: CloudRow };

export type PhoneSent = { view: 'sent' | 'queued' | 'refused'; reason?: string };

const NOT_REACHABLE = 'Your cloud host is not reachable.';

/**
 * Bring the saved sends up to date. The queue is asked only of an open session;
 * the outbox is read first, so what is confirmed meanwhile is not thought lost.
 */
async function settleSends(client: CloudClient | null, saved: () => CloudClientState, mirror: PhoneMirrorCache) {
  const kept = new Set(mirror.sends().map((s) => s.id));
  const { ops = [], opsDone = [] } = client?.state ?? saved();
  const state = { ops: [...ops], opsDone: [...opsDone] };
  const queue = client ? await readQueue(client).catch(() => null) : null;
  mirror.updateSends((now) => [...phoneSends(now.filter((s) => kept.has(s.id)), state, queue), ...now.filter((s) => !kept.has(s.id))]);
  // One the host has forgotten may be in the chat saved here.
  for (const chatId of new Set(mirror.sends().filter((s) => s.state === 'lost' && !s.dismissed).map((s) => s.chatId))) {
    const page = await mirror.cached(chatId);
    if (page) mirror.updateSends((now) => phoneSendsShown(now, chatId, page.messages));
  }
  return { queue: queue ?? [], state };
}

/** After a catch-up: send what is due under the same ids, and hear what became of each send. */
export async function afterRefresh(client: CloudClient, mirror: PhoneMirrorCache): Promise<void> {
  dropGivenUpSends(client);
  if (phoneReplayDue(client.state)) await replayOutbox(client);
  // Not waited for: making a workspace takes longer than a catch-up.
  if (mirror.starting().length) void driveNewChats(client, mirror);
  // A dropped one too: the Mac may yet say it went.
  const unsettled = (s: PhoneSend) => s.state === 'unsent' || s.state === 'waiting' || s.state === 'held' || (s.state === 'dropped' && !s.dismissed);
  if (mirror.sends().some(unsettled)) await settleSends(client, () => client.state, mirror);
}

/** Reading, sending, stopping and answering from an opened chat (C10). */
export function phoneChatActions(session: {
  hydrate(): Promise<void>;
  openSession(relayUrl: string, sessionTokens: string[]): Promise<CloudClient | null>;
  clientFor(relayUrl: string, sessionTokens: string[]): CloudClient;
  live(): CloudClient | null;
  mirror: PhoneMirrorCache;
  saved(): CloudClientState;
  withdraw(opIds: string[]): void;
}) {
  const { hydrate, openSession, clientFor, live, mirror, saved, withdraw } = session;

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
    ...phoneNewActions({ hydrate, openSession, clientFor, live, mirror, withdraw }),

    /** Null when the chat is no longer there. Wakes nothing. Rejects when the host is not reachable. */
    async chatPage(relayUrl: string, sessionTokens: string[], ref: PhoneChatRef, before?: number): Promise<PhoneChatPage | null> {
      const { client, open } = await reach(relayUrl, sessionTokens);
      if (!open) throw new Error(NOT_REACHABLE);
      if (ref.kind === 'mac') {
        const page = await mirror.read(client, ref.chatId, before);
        if (page) mirror.updateSends((now) => phoneSendsShown(now, ref.chatId, page.messages));
        return page && { messages: page.messages, from: page.from, status: page.status, live: true };
      }
      const read = await readWorkspacePage(client, ref.workspaceId, ref.chatId, before);
      return read && { messages: read.page.messages, from: read.page.from, status: read.page.status, live: read.live, at: read.at };
    },

    async chatExtras(ref: PhoneChatRef): Promise<PhoneChatExtras> {
      await hydrate();
      const client = live();
      const { queue, state } = await settleSends(client, saved, mirror);
      const row = ref.kind === 'cloud' ? (client?.state ?? saved()).rows?.[ref.workspaceId] : undefined;
      return { queue, state, sends: mirror.sends(), ...(row ? { row } : {}) };
    },

    /** The person has read that one did not go. */
    async dismissSend(id: string, chatId: string): Promise<void> {
      await hydrate();
      mirror.updateSends((now) =>
        now.some((s) => s.id === id) ? now.map((s) => (s.id === id ? { ...s, dismissed: true } : s)) : [...now, { id, chatId, text: '', at: 0, state: 'refused', dismissed: true }],
      );
    },

    /**
     * `ask`: the question a Mac chat's answer is for. With no session open the
     * message is saved and `queued` at once, not after a connection times out:
     * opening the session then sends it, under the same id. `planMode`: a cloud
     * chat's Plan switch, when the person set it for this message.
     */
    async sendToChat(relayUrl: string, sessionTokens: string[], ref: PhoneChatRef, text: string, ask?: string, planMode?: boolean): Promise<PhoneSent> {
      await hydrate();
      const now = live();
      const client = now ?? clientFor(relayUrl, sessionTokens);
      const id = newOpId();
      // Saved here before it is sent, so it is on screen whatever happens to the send.
      mirror.updateSends((kept) => [...kept, { id, chatId: ref.chatId, ...(ref.kind === 'cloud' ? { cloud: ref.workspaceId } : {}), text, at: client.now(), state: 'unsent' }]);
      const forget = () => mirror.updateSends((kept) => kept.filter((s) => s.id !== id));
      let result: { view: string; reason?: string };
      try {
        result =
          ref.kind === 'mac'
            ? await queueForMac(client, { chatId: ref.chatId, text, ...(ask ? { ask } : {}) }, { id })
            : await workspaceOp(client, ref.workspaceId, 'send', { chatId: ref.chatId, text, askedBy: 'person', ...(planMode === undefined ? {} : { planMode }) }, { opId: id });
      } catch (err) {
        if (!client.state.ops.some((o) => o.op.opId === id)) forget();
        throw err;
      }
      // A queued result carries why in `reason`, which `sent` keeps only for a refusal.
      const done = sent(result);
      if (done.view === 'refused') forget();
      else if (ref.kind === 'mac' && done.view === 'sent') mirror.updateSends((kept) => kept.map((s) => (s.id === id ? { ...s, state: 'waiting' } : s)));
      else if (ref.kind === 'cloud' && done.view === 'sent') forget();
      // The cloud answered that the workspace could not take it: worth saying, unlike a reply merely late.
      else if (ref.kind === 'cloud' && /did not wake|owner-offline/.test(result.reason ?? ''))
        mirror.updateSends((kept) => kept.map((s) => (s.id === id ? { ...s, reason: 'the workspace did not wake' } : s)));
      if (!now) void openSession(relayUrl, sessionTokens).catch(() => undefined);
      return done;
    },

    /** Stop a cloud chat's turn. Never saved for later: a stopped machine has nothing running. */
    async stopChat(relayUrl: string, sessionTokens: string[], workspaceId: string, chatId: string, turnId: string): Promise<PhoneSent> {
      const { client, open } = await reach(relayUrl, sessionTokens);
      if (!open) return { view: 'refused', reason: NOT_REACHABLE };
      const done = await stopCloudTurn(client, workspaceId, chatId, turnId);
      if (done.view === 'applied') return { view: 'sent' };
      return { view: 'refused', reason: done.view === 'unreachable' ? phoneStopNote(done.reason) : `Not stopped: ${done.reason}.` };
    },

    /** The person has read that a first message was not delivered (C11): cleared on every device. */
    async dismissUnsent(relayUrl: string, sessionTokens: string[], workspaceId: string): Promise<void> {
      const { client } = await reach(relayUrl, sessionTokens);
      await dismissCloudUnsent(client, workspaceId);
    },

    async answerChat(relayUrl: string, sessionTokens: string[], workspaceId: string, chatId: string, askId: string, answer: string | TurnAnswer): Promise<PhoneSent> {
      const { client, open } = await reach(relayUrl, sessionTokens);
      if (!open) return { view: 'refused', reason: NOT_REACHABLE };
      return sent(await answerWorkspaceAsk(client, workspaceId, chatId, askId, answer));
    },
  };
}
