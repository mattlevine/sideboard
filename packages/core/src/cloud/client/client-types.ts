import type { AppMessage, ClientCaps, ClientMode } from '../channel.js';
import { b64urlBytes, equalBytes } from '../encoding.js';
import type { SecretSource } from './client-outbox.js';
import type { OpDone, OutboxOp } from './client-state.js';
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
  /** The protected store a push is rebuilt from at send time (the Mac's vault, the phone's secure storage). */
  secrets?: SecretSource;
  /** §19.1 R6 capabilities; `false` plays a client from before R6 (tests). */
  caps?: ClientCaps | false;
};

export type CloudClientEvent =
  | { kind: 'host-online'; online: boolean }
  | { kind: 'host-key-mismatch'; relayKey: string; relayCode: string; execCode: string }
  | { kind: 'session-open'; role: string; hold: boolean }
  | { kind: 'session-closed'; reason: string }
  | { kind: 'refused'; reason: string }
  | { kind: 'lock-confirmed' }
  | { kind: 'forgotten' }
  /** An operation finished (§19.1 R2): applied, refused, or settled as unknown, stale, not delivered. */
  | { kind: 'op'; op: OutboxOp['op']; done: OpDone }
  /** Journal entries applied (`seqs`), or a snapshot taken (`head`). */
  | { kind: 'journal'; seqs: number[]; head: number | null };

/** One relay message as an object, or null for anything else. */
export function parseRelayJson(data: unknown): Record<string, unknown> | null {
  try {
    const value = JSON.parse(String(data)) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** `opId`: an `op` request takes only its own operation's reply (third review of #600), never a late one for another. */
export type Waiter = { op: string; opId?: string; types: string[]; resolve: (msg: AppMessage) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> };
export type RelayWaiter = { type: string; resolve: (msg: Record<string, unknown>) => void; timer: ReturnType<typeof setTimeout> };

export function sameKey(a: string, b: string | undefined): boolean {
  const left = b64urlBytes(a, 32);
  const right = b64urlBytes(b, 32);
  return Boolean(left && right && equalBytes(left, right));
}
