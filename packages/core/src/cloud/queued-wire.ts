import { canonicalJson, sha256B64url, utf8 } from './encoding.js';
import { isPublicKey, LINE_PREFIX, signLine, verifyLine } from './keys.js';
import { MIRROR_CHAT_ID } from './mirror-wire.js';
import type { TranscriptPage } from './workspace/transcript-page.js';

/**
 * A message the person wrote on a paired device for a chat only their Mac can
 * run, held by the cloud host until the Mac takes it
 * (docs/system/self-hosted-cloud.md §25.3, T15a, C10). It carries the device's
 * signature: the host can delay or drop it, never write or change one. It is
 * the person's words and nothing else: no tool call, command or setting. No
 * Node APIs: the phone signs with this.
 */
export type QueuedMessage = {
  v: 1;
  /** The operation id it was sent under: the Mac runs each id once. */
  id: string;
  /** The cloud host's pinned key: a message for one stack means nothing on another. */
  host: string;
  /** The signing device's public key. */
  device: string;
  chatId: string;
  text: string;
  /** When the person sent it, by the device's clock. */
  at: number;
  /** An answer: which question it answers ({@link questionBinding}). */
  ask?: string;
};

export type SignedQueuedMessage = { message: QueuedMessage; sig: string };

/** `held`: the Mac has it and waits for the person there. `dropped`: the Mac did not take it in time. */
export type QueuedState = 'waiting' | 'held' | 'delivered' | 'refused' | 'dropped';
export type QueuedItem = SignedQueuedMessage & {
  state: QueuedState;
  reason?: string;
  changedAt: number;
  /** Set by the host: it was handed to the owner Mac, so only the Mac may run it. */
  seen?: true;
  /** Set by the host: the cloud took it, and the Mac is never given it. */
  by?: 'cloud';
  /** Said to the device while it waits and the Mac is away: why the cloud is not running it. */
  why?: string;
  /** The cloud runs it if the Mac stays away. */
  soon?: true;
};

/** Older than this when the Mac gets it, it runs only if the person says so again. */
export const QUEUED_ASK_AFTER_MS = 24 * 60 * 60 * 1000;
/** Older than this it never runs (a phone stops trying to deliver at the same age). */
export const QUEUED_EXPIRES_MS = 7 * 24 * 60 * 60 * 1000;
export const QUEUED_TEXT_MAX = 20_000;
const ASK_MAX = 8_000;
const ID = /^[A-Za-z0-9_-]{22}$/;

export const QUEUED_NOT_TAKEN = 'your Mac did not take it within 7 days';
/** How long the host keeps a finished or dropped one, so the device that sent it can say what became of it. */
export const QUEUED_KEPT_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * One asking of one question: the message that asked (its time), the tool call,
 * and the questions as mirrored. The same words asked again are another one, so
 * an old answer is not taken for them.
 */
export function questionBinding(askedAt: string | undefined, toolCallId: string, signature: string): string {
  return sha256B64url(utf8(canonicalJson([askedAt ?? '', toolCallId, signature])));
}

/** The message as signed, or null: only these fields, each in bounds. */
export function parseQueuedMessage(raw: unknown): QueuedMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  const { v, id, host, device, chatId, text, at, ask } = m;
  if (v !== 1 || typeof id !== 'string' || !ID.test(id) || typeof host !== 'string' || !isPublicKey(host) || typeof device !== 'string' || !isPublicKey(device)) return null;
  if (typeof chatId !== 'string' || !MIRROR_CHAT_ID.test(chatId) || typeof text !== 'string' || !text.trim() || text.length > QUEUED_TEXT_MAX) return null;
  if (typeof at !== 'number' || !Number.isSafeInteger(at) || at < 0) return null;
  if (ask !== undefined && (typeof ask !== 'string' || !ask || ask.length > ASK_MAX)) return null;
  return { v, id, host, device, chatId, text, at, ...(ask === undefined ? {} : { ask }) };
}

const bytes = (message: QueuedMessage) => utf8(canonicalJson(message));

export function signQueuedMessage(secretKey: string, message: QueuedMessage): SignedQueuedMessage {
  return { message, sig: signLine(secretKey, LINE_PREFIX.queued, bytes(message)) };
}

/** The message, only if the device it names signed exactly this. */
export function verifyQueuedMessage(raw: unknown): QueuedMessage | null {
  const { message: body, sig } = (raw ?? {}) as { message?: unknown; sig?: unknown };
  const message = parseQueuedMessage(body);
  if (!message || typeof sig !== 'string') return null;
  return verifyLine(message.device, LINE_PREFIX.queued, bytes(message), sig) ? message : null;
}

/** One page of a cloud chat as the host answers it. `live` false: its machine is stopped, and this is the last copy, from `at`. */
export type CloudChatPage = { page: TranscriptPage; live: boolean; at: number };
