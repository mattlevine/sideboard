import { readAssistants, revokeConnector, type CloudAssistantsView } from '../../packages/core/src/cloud/client/assistants';
import type { CloudClient } from '../../packages/core/src/cloud/client/cloud-client';
import { revokeSecret } from '../../packages/core/src/cloud/client/client-flows';
import { REVOKE_STATE_TEXT } from '../../packages/core/src/cloud/client/client-state';
import type { MirrorTranscript } from '../../packages/core/src/cloud/mirror-wire';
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
