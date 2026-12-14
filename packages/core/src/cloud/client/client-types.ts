import type { ClientMode } from '../channel.js';
import type { CloudClientStore } from './client-state.js';

/** Types for {@link CloudClient} (cloud-client.ts). No Node APIs, so the phone app imports them. */

/** The WHATWG WebSocket surface (React Native, browsers, Node's `ws`). */
export type WebSocketLike = {
  readyState: number;
  send(data: string): void;
  close(): void;
  addEventListener(type: 'open' | 'message' | 'close' | 'error', fn: (event: { data?: unknown }) => void): void;
};

export type CloudClientOptions = {
  relayUrl: string;
  deviceId: string;
  /** Mac: the relay account credential. Phone: its Mac session tokens. */
  credentials: { accountToken?: string; sessionTokens?: string[] };
  store: CloudClientStore;
  openSocket: (url: string) => WebSocketLike;
  /** `owner` only for the first approval from the deploying Mac. */
  mode: ClientMode;
  ownerSecret?: string;
  /** Owner mode: the key `deploy` read through Fly exec. Compared byte for byte. */
  execKey?: string;
  now?: () => number;
  onEvent?: (event: CloudClientEvent) => void;
  /** Resume (sync, attest, audit) on its own whenever the relay says the host is back online. */
  autoResume?: boolean;
};

export type CloudClientEvent =
  | { kind: 'host-online'; online: boolean }
  | { kind: 'host-key-mismatch'; relayKey: string; relayCode: string; execCode: string }
  | { kind: 'session-open'; role: string; hold: boolean }
  | { kind: 'session-closed'; reason: string }
  | { kind: 'refused'; reason: string }
  | { kind: 'lock-confirmed' }
  | { kind: 'forgotten' }
  /** Journal entries applied (`seqs`), or a snapshot taken (`head`). */
  | { kind: 'journal'; seqs: number[]; head: number | null };
