import { canonicalJson, utf8 } from '../cloud/encoding.js';

/**
 * Relay messages for cloud hosts (docs/system/self-hosted-cloud.md §5.1).
 * They share the phone socket path (`/remote`). The relay routes E2E frames
 * between one cloud host and several clients (Macs and phones) by channel id,
 * and keeps copies of the revocation log and host ledger. It never reads a frame.
 */

/**
 * The relay stores and forwards a validly signed log entry of a kind it does
 * not know (§19.1 R3). A host refuses to turn Assistants on against a relay
 * that does not advertise this.
 */
export const RELAY_FEATURE_LOG_KINDS_OPEN = 'log-kinds-open';

/** S3b: this relay gives cloud hosts an assistant address (`/mcp-edge/session` for a cloud device). */
export const RELAY_FEATURE_CLOUD_EDGE = 'cloud-edge';
export const CLOUD_RELAY_FEATURES = ['device-kinds', 'enroll', RELAY_FEATURE_LOG_KINDS_OPEN] as const;

export type CloudEvidenceError = 'not-found' | 'forbidden' | 'challenge';

/** `cloud_evidence_challenge`'s credential as sent. The relay requires exactly one field; anything else is `forbidden`. */
export type CloudEvidenceCredential = { accountToken?: string; sessionTokens?: string[] };

/** Frames are E2E ciphertext; a large diff or file still fits. */
export const MAX_CLOUD_FRAME = 4 * 1024 * 1024;
export const MAX_LOG_APPEND = 200;
export const MAX_CLOUD_CHANNELS = 16;

export type CloudHostRow = {
  deviceId: string;
  deviceLabel: string;
  identityKey: string;
  online: boolean;
  /** The relay holds a committed `owner-bound` entry for this host. */
  ownerBound: boolean;
  createdAt: number;
};

/** `registered.features`: this relay sends a push when a cloud host asks. A host says nothing to one without it. */
export const RELAY_FEATURE_CLOUD_PUSH = 'cloud-push';

/**
 * `registered.features`: this relay also takes an automation's push kinds and
 * `cloud_deadline` (relay/deadman.ts). A host sends neither to one without it.
 */
export const RELAY_FEATURE_CLOUD_ALERTS = 'cloud-alerts';

/**
 * Why a cloud host wants its owner's phone: a notice of its own is in Needs
 * you (`needs_you`), an agent or a visitor asks for an answer (`ask`), or the
 * host restarted and waits in hold (`waiting`). `ask` reads the same on the
 * phone and has its own limit, so asks cannot use up the notices' share. The
 * relay writes the sentence; a host sends only the kind and an opaque id.
 *
 * The automations' kinds: a run had an alert, one stopped running, the cloud is
 * behind the Mac's files or took new ones, the responder has an action to check
 * or gave no response. The relay's own, which no host sends: `missed`
 * (deadman.ts), `removed` (the host left the account), `watch_ended` (the
 * host stopped expecting check-ins while one was overdue) and `locked` (a Lock
 * the relay stored and did not then forget the host for). So are the account
 * notices (relay-account-events.md).
 */
export type CloudPushKind = CloudHostPushKind | 'missed' | 'removed' | 'watch_ended' | 'locked' | AccountNoticeKind;
export type AccountNoticeKind = 'signed_in' | 'provider_added' | 'mac_added' | 'mac_removed' | 'phone_added' | 'phone_off' | 'cloud_off' | 'cloud_phone_removed' | 'cloud_phone_replaced';
export type CloudHostPushKind = 'needs_you' | 'ask' | 'waiting' | 'alert' | 'stopped' | 'behind' | 'version' | 'action' | 'unanswered' | 'unanswered_cap' | 'unanswered_key' | 'unanswered_declined' | 'unanswered_time';
const HOST_PUSH_KINDS: readonly string[] = ['needs_you', 'ask', 'waiting', 'alert', 'stopped', 'behind', 'version', 'action', 'unanswered', 'unanswered_cap', 'unanswered_key', 'unanswered_declined', 'unanswered_time'] satisfies CloudHostPushKind[];

/** A push id: random, so it says nothing about what it stands for. */
export const CLOUD_PUSH_ID = /^[A-Za-z0-9_-]{22}$/;

/**
 * `sent`, `duplicate` (that id went already), `nobody` (no enrolled phone
 * asks for alerts) are final. `limited` and `retry` are not.
 */
export type CloudPushResult = 'sent' | 'duplicate' | 'nobody' | 'limited' | 'retry';

export type CloudPushRegistration = { deviceId: string; token: string; keyId: string; on: boolean };

/** The bytes a phone signs with its enrolled key (`signLine(secret, LINE_PREFIX.push, …)`). */
export function cloudPushSigningBytes({ deviceId, token, keyId, on }: CloudPushRegistration): Uint8Array {
  return utf8(canonicalJson({ deviceId, token, keyId, on: on ? 'yes' : 'no' }));
}

/** Cloud host → relay */
export type CloudHostMessage =
  | {
      type: 'host_register';
      kind: 'cloud';
      deviceId: string;
      deviceLabel: string;
      hostSecret: string;
      identityKey: string;
      enrollToken?: string;
    }
  | { type: 'cloud_frame'; channel: string; frame: string }
  | { type: 'cloud_close'; channel: string; reason: string }
  | { type: 'cloud_log_fetch' }
  | { type: 'cloud_log_append'; entries: unknown[] }
  | { type: 'cloud_ledger_put'; ledger: string }
  | { type: 'cloud_push'; kind: CloudHostPushKind; id: string }
  /** When to expect this host's next check-in, from now; null: nothing to watch. */
  | { type: 'cloud_deadline'; within: number | null };

/** Client (Mac in its client role, or phone) → relay */
export type CloudClientMessage =
  | { type: 'cloud_list'; accountToken?: string; sessionTokens?: string[] }
  | { type: 'cloud_attach'; deviceId: string; accountToken?: string; sessionTokens?: string[] }
  | { type: 'cloud_detach' }
  | { type: 'cloud_frame'; frame: string }
  | { type: 'cloud_log_fetch' }
  | { type: 'cloud_log_append'; entries: unknown[] }
  /** Lock's relay half. Authorized by the attachment, or by its own credential when the host already closed the channel. */
  | { type: 'cloud_forget'; lockId: string; deviceId?: string; accountToken?: string; sessionTokens?: string[] }
  /**
   * §19.1 R7, step 1: authenticate a Mac credential or phone session directly
   * (no attachment, no live device needed) for a single-use challenge bound
   * to this connection. The credential is exactly one of the two.
   */
  | { type: 'cloud_evidence_challenge'; deviceId: string; credential: CloudEvidenceCredential }
  /** §19.1 R7, step 2, on the same connection: read a live or forgotten host's log and ledger copies, signed by an enrolled key. */
  | { type: 'cloud_evidence'; deviceId: string; challenge: string; keyId: string; sig: string }
  /**
   * A phone asks for (or, `on: false`, stops) its cloud host's pushes. No
   * attachment and no live host needed. `sig` proves the enrolled key; turning
   * on also needs the account, as attaching does.
   */
  | ({ type: 'cloud_push_register'; sig: string; accountToken?: string; sessionTokens?: string[] } & CloudPushRegistration);

export type CloudInboundMessage = CloudHostMessage | CloudClientMessage;

/** Relay → cloud host or client */
export type CloudRelayMessage =
  | { type: 'registered'; deviceId: string; deviceLabel: string; features?: string[] }
  | { type: 'cloud_push_ack'; id: string; result: CloudPushResult }
  | { type: 'cloud_push_registered'; deviceId: string; on: boolean }
  | { type: 'cloud_hosts'; hosts: CloudHostRow[] }
  | { type: 'cloud_attached'; deviceId: string; channel: string; online: boolean; ownerBound: boolean; identityKey: string }
  | { type: 'cloud_open'; channel: string }
  | { type: 'cloud_close'; channel: string }
  | { type: 'cloud_closed'; reason: string }
  | { type: 'cloud_host'; online: boolean }
  | { type: 'cloud_frame'; channel?: string; frame: string }
  | { type: 'cloud_log'; entries: unknown[]; ledger: string | null }
  | { type: 'cloud_log_added'; entries: unknown[] }
  | { type: 'cloud_log_ack'; accepted: string[]; refused: { id: string; reason: string }[]; committed: boolean }
  | { type: 'cloud_ledger_ack'; result: 'stored' | 'kept' | 'invalid' }
  /** S3b: `edgeReachableUntil` is the last edge credential's expiry (ms), null when none is live, `unknown` shortly after a relay restart (§17.5). */
  | { type: 'cloud_forgotten'; deviceId: string; edgeReachableUntil?: number | null | 'unknown' }
  /** `accountId` is the authenticated caller's account, which the step-2 signature names. */
  | { type: 'cloud_evidence_challenge'; challenge: string; accountId: string; expiresAt: number }
  /** Step 1 refused: the credential is missing, has both fields, or does not authenticate. Says nothing about `deviceId`. */
  | { type: 'cloud_evidence_challenge'; error: 'forbidden' }
  | {
      type: 'cloud_evidence';
      deviceId: string;
      status: 'live' | 'tombstoned';
      log: unknown[];
      ledger: string | null;
      forgottenAt?: number;
    }
  | { type: 'cloud_evidence'; error: CloudEvidenceError }
  | { type: 'error'; message: string };

function str(value: unknown, max = 4096): string {
  return typeof value === 'string' && value.length <= max ? value.trim() : '';
}

function tokens(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0 && item.length < 200)
    .map((item) => item.trim())
    .slice(0, 32);
}

function credentials(parsed: Record<string, unknown>): { accountToken?: string; sessionTokens?: string[] } {
  const accountToken = str(parsed.accountToken, 200);
  const sessionTokens = tokens(parsed.sessionTokens);
  return { ...(accountToken ? { accountToken } : {}), ...(sessionTokens?.length ? { sessionTokens } : {}) };
}

/**
 * Parse a cloud message, or null when `raw` is not one (the phone/Mac hub
 * handles it). A `host_register` is a cloud message only with `kind: "cloud"`.
 * Returns `'invalid'` for a cloud message type with a bad shape.
 */
export function parseCloudMessage(raw: string): CloudInboundMessage | 'invalid' | null {
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    parsed = value as Record<string, unknown>;
  } catch {
    return null;
  }
  const type = parsed.type;
  if (type === 'host_register') {
    if (parsed.kind !== 'cloud') return null;
    const deviceId = str(parsed.deviceId, 80);
    const deviceLabel = str(parsed.deviceLabel, 80);
    const hostSecret = str(parsed.hostSecret, 200);
    const identityKey = str(parsed.identityKey, 100);
    const enrollToken = str(parsed.enrollToken, 200);
    if (!deviceId || !hostSecret || !identityKey) return 'invalid';
    return {
      type,
      kind: 'cloud',
      deviceId,
      deviceLabel,
      hostSecret,
      identityKey,
      ...(enrollToken ? { enrollToken } : {}),
    };
  }
  if (typeof type !== 'string' || !type.startsWith('cloud_')) return null;
  switch (type) {
    case 'cloud_frame': {
      const frame = typeof parsed.frame === 'string' && parsed.frame.length <= MAX_CLOUD_FRAME ? parsed.frame : '';
      if (!frame) return 'invalid';
      const channel = str(parsed.channel, 64);
      return channel ? { type, channel, frame } : { type, frame };
    }
    case 'cloud_close': {
      const channel = str(parsed.channel, 64);
      return channel ? { type, channel, reason: str(parsed.reason, 200) } : 'invalid';
    }
    case 'cloud_log_fetch':
      return { type };
    case 'cloud_detach':
      return { type };
    case 'cloud_log_append':
      if (!Array.isArray(parsed.entries) || parsed.entries.length > MAX_LOG_APPEND) return 'invalid';
      return { type, entries: parsed.entries };
    case 'cloud_ledger_put': {
      const ledger = typeof parsed.ledger === 'string' ? parsed.ledger : '';
      return ledger ? { type, ledger } : 'invalid';
    }
    case 'cloud_list':
      return { type, ...credentials(parsed) };
    case 'cloud_attach': {
      const deviceId = str(parsed.deviceId, 80);
      return deviceId ? { type, deviceId, ...credentials(parsed) } : 'invalid';
    }
    case 'cloud_forget': {
      const lockId = str(parsed.lockId, 64);
      const deviceId = str(parsed.deviceId, 80);
      return lockId ? { type, lockId, ...(deviceId ? { deviceId } : {}), ...credentials(parsed) } : 'invalid';
    }
    case 'cloud_push': {
      const id = str(parsed.id, 64);
      const kind = parsed.kind;
      return CLOUD_PUSH_ID.test(id) && typeof kind === 'string' && HOST_PUSH_KINDS.includes(kind) ? { type, kind: kind as CloudHostPushKind, id } : 'invalid';
    }
    case 'cloud_deadline': {
      const within = parsed.within;
      return within === null || (typeof within === 'number' && Number.isFinite(within) && within > 0) ? { type, within } : 'invalid';
    }
    case 'cloud_push_register': {
      const deviceId = str(parsed.deviceId, 80);
      const token = str(parsed.token, 200);
      const keyId = str(parsed.keyId, 100);
      const sig = str(parsed.sig, 200);
      if (!deviceId || !keyId || !sig || typeof parsed.on !== 'boolean' || (parsed.on && !token)) return 'invalid';
      return { type, deviceId, token, keyId, on: parsed.on, sig, ...credentials(parsed) };
    }
    case 'cloud_evidence_challenge': {
      const deviceId = str(parsed.deviceId, 80);
      const credential = parsed.credential && typeof parsed.credential === 'object' && !Array.isArray(parsed.credential) ? credentials(parsed.credential as Record<string, unknown>) : {};
      return deviceId ? { type, deviceId, credential } : 'invalid';
    }
    case 'cloud_evidence': {
      const deviceId = str(parsed.deviceId, 80);
      const challenge = str(parsed.challenge, 64);
      const keyId = str(parsed.keyId, 100);
      const sig = str(parsed.sig, 200);
      return deviceId && challenge && keyId && sig ? { type, deviceId, challenge, keyId, sig } : 'invalid';
    }
    default:
      return 'invalid';
  }
}

/** Parse a relay → client/host cloud message. Null when it is not one. */
export function parseCloudRelayMessage(raw: string): CloudRelayMessage | null {
  let parsed: Record<string, unknown>;
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    parsed = value as Record<string, unknown>;
  } catch {
    return null;
  }
  const type = parsed.type;
  if (type === 'registered' || type === 'error') return parsed as CloudRelayMessage;
  if (typeof type !== 'string' || !type.startsWith('cloud_')) return null;
  return parsed as CloudRelayMessage;
}

/**
 * The relay refused a client's `cloud_frame` (its byte budget, or its host's
 * send queue). The frame was never delivered, so the E2E session's counters
 * no longer agree: the client closes that session and resumes (§5.1).
 */
export const CLOUD_BUSY = 'cloud host is busy; slow down';
/** A client message on a socket with no attachment (its channel was closed, or it never attached). */
export const CLOUD_NOT_ATTACHED = 'attach to the cloud host first';
/** `cloud_list` credentials the relay does not know: a refusal, not a failure to answer. */
export const CLOUD_SIGN_IN = 'sign in required';
