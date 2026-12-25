import { b64urlBytes, canonicalJson, toB64url, utf8 } from './encoding.js';
import { cloudRandomBytes, LINE_PREFIX, publicKeyFor, signLine, verifyLine } from './keys.js';
import type { LogState } from './revocation-log.js';

/**
 * Approval payloads (docs/system/self-hosted-cloud.md §17.4, §19.1 R5): what a
 * person's device signs to answer an ask on the cloud host, plus the
 * `audit-continue` acknowledgement of §19.1 R1. Pure (no Node APIs), so the
 * phone app imports it as well as the host.
 *
 * - The signature is Ed25519 by the device's enrolled key over
 *   `"sideboard-approval/v1\n" ‖ canonicalJson(payload)`.
 * - `decision` is inside the signed payload, so a deny can never be turned
 *   into an allow.
 * - Parsing is strict: exact key sets (no missing, no extra), exact types, and
 *   length limits. base64url values must be canonical (re-encoding gives the
 *   same string), so one value has exactly one spelling.
 * - Arrays keep the order given and are compared element by element against
 *   the pending ask. Set-like arrays (`scopes`, `projects`) refuse duplicates;
 *   `imageSha256s` is ordered content and may repeat an image.
 * - Times are epoch milliseconds. Hashes (`*Sha256`, `argsSha256` over the
 *   arguments' canonical JSON) are SHA-256 as base64url (43 chars).
 * - S1 wires none of this to an effect. The caller that commits an answer
 *   records the nonce in the same transaction (§18.4).
 */

export const APPROVAL_VERSION = 1;
/** `expiresAt` is at most this long after the device signs. */
export const MAX_APPROVAL_TTL_MS = 10 * 60_000;
/** The owner tolerates a device clock this far ahead when checking the window. */
export const APPROVAL_CLOCK_SKEW_MS = 30_000;
/** 128-bit nonce: 22 base64url characters. */
export const APPROVAL_NONCE_BYTES = 16;

export type ApprovalDecision = 'allow' | 'deny';
export type MergeMethod = 'merge' | 'squash' | 'rebase';

export type ApprovalFields = {
  'connector-consent': {
    authRequestId: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    resource: string;
    scopes: string[];
    projects: string[];
    shortCode: string;
  };
  merge: { repo: string; pr: number; base: string; headSha: string; method: MergeMethod; workspace: string };
  post: { draftId: string; textSha256: string; imageSha256s: string[]; account: string };
  upload: { draftId: string; repo: string; pr: number; captionSha256: string; imageSha256s: string[] };
  archive: { workspaceId: string; machineId: string; volumeId: string };
  'mcp-write': { serverId: string; tool: string; argsSha256: string; workspace: string; launch: string };
  /** F2: an answer to what a cloud turn asked (turn-ask.ts). The workspace checks it, not the cloud host. */
  'turn-ask': { workspace: string; chat: string; askSha256: string; answerSha256: string };
};

export type ApprovalKind = keyof ApprovalFields;

/** The pending ask as the host holds it: everything the answer must match exactly. */
export type ApprovalAsk<K extends ApprovalKind = ApprovalKind> = K extends ApprovalKind
  ? { kind: K; askId: string } & ApprovalFields[K]
  : never;

export type ApprovalCommon = {
  v: 1;
  /** The cloud host's identity key (base64url public key). */
  host: string;
  /** The host's boot id (32 random bytes, base64url). */
  boot: string;
  decision: ApprovalDecision;
  expiresAt: number;
  nonce: string;
};

export type ApprovalPayload<K extends ApprovalKind = ApprovalKind> = K extends ApprovalKind
  ? ApprovalCommon & ApprovalAsk<K>
  : never;

export type SignedApproval = { payload: ApprovalPayload; signer: string; sig: string };

// --- field checks ---------------------------------------------------------------

type Check = (value: unknown) => boolean;

const ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const PRINTABLE_RE = /^[\x21-\x7e]+$/;
/** RFC 6749 §3.3 scope-token characters. */
const SCOPE_RE = /^[\x21\x23-\x5b\x5d-\x7e]{1,128}$/;
const SHORT_CODE_RE = /^[A-Z0-9-]{4,16}$/;
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const GIT_SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** MCP tool names: 1–128 of `A-Z a-z 0-9 _ - .`. */
const TOOL_RE = /^[A-Za-z0-9_.-]{1,128}$/;

const id: Check = (v) => typeof v === 'string' && ID_RE.test(v);
const printable =
  (max: number): Check =>
  (v) =>
    typeof v === 'string' && v.length <= max && PRINTABLE_RE.test(v);
const matches =
  (re: RegExp): Check =>
  (v) =>
    typeof v === 'string' && re.test(v);
const oneOf =
  (...values: string[]): Check =>
  (v) =>
    typeof v === 'string' && values.includes(v);
const posInt: Check = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
/** base64url of exactly `bytes` bytes, in its one canonical spelling. */
const b64 =
  (bytes: number): Check =>
  (v) => {
    const raw = b64urlBytes(v, bytes);
    return raw !== null && toB64url(raw) === v;
  };
const key32 = b64(32);
const sha256 = b64(32);

function list(item: Check, opts: { min?: number; max: number; unique?: boolean }): Check {
  return (v) => {
    if (!Array.isArray(v) || v.length < (opts.min ?? 0) || v.length > opts.max) return false;
    // Index loop, not every(): a sparse array's holes must fail, not be skipped.
    for (let i = 0; i < v.length; i++) if (!item(v[i])) return false;
    return !opts.unique || new Set(v).size === v.length;
  };
}

const COMMON: Record<keyof ApprovalCommon, Check> = {
  v: (v) => v === APPROVAL_VERSION,
  host: key32,
  boot: key32,
  decision: oneOf('allow', 'deny'),
  expiresAt: posInt,
  nonce: b64(APPROVAL_NONCE_BYTES),
};

const ASK_BASE: Record<'kind' | 'askId', Check> = { kind: (v) => typeof v === 'string', askId: id };

/** The canonical schema of each kind's own fields (§19.1 R5). */
export const APPROVAL_SCHEMAS: { readonly [K in ApprovalKind]: Readonly<Record<keyof ApprovalFields[K], Check>> } = {
  'connector-consent': {
    authRequestId: id,
    clientId: printable(2048),
    redirectUri: printable(2048),
    // PKCE S256: base64url of a SHA-256 digest.
    codeChallenge: b64(32),
    resource: printable(2048),
    scopes: list(matches(SCOPE_RE), { max: 64, unique: true }),
    projects: list(id, { max: 256, unique: true }),
    shortCode: matches(SHORT_CODE_RE),
  },
  merge: {
    repo: matches(REPO_RE),
    pr: posInt,
    base: printable(255),
    headSha: matches(GIT_SHA_RE),
    method: oneOf('merge', 'squash', 'rebase'),
    workspace: id,
  },
  post: { draftId: id, textSha256: sha256, imageSha256s: list(sha256, { max: 16 }), account: printable(128) },
  upload: {
    draftId: id,
    repo: matches(REPO_RE),
    pr: posInt,
    captionSha256: sha256,
    imageSha256s: list(sha256, { min: 1, max: 16 }),
  },
  archive: { workspaceId: id, machineId: id, volumeId: id },
  'mcp-write': { serverId: id, tool: matches(TOOL_RE), argsSha256: sha256, workspace: id, launch: id },
  'turn-ask': { workspace: id, chat: id, askSha256: sha256, answerSha256: sha256 },
};

export const APPROVAL_KINDS = Object.keys(APPROVAL_SCHEMAS) as ApprovalKind[];

export function isApprovalKind(value: unknown): value is ApprovalKind {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(APPROVAL_SCHEMAS, value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Exactly these keys, each passing its check. Returns a fresh object holding
 * only those keys (arrays copied), or null.
 */
function pick(raw: unknown, schema: Record<string, Check>): Record<string, unknown> | null {
  if (!isPlainObject(raw)) return null;
  const want = Object.keys(schema).sort();
  const have = Object.keys(raw).sort();
  if (want.length !== have.length || want.some((key, i) => key !== have[i])) return null;
  const out: Record<string, unknown> = {};
  for (const key of want) {
    const value = raw[key];
    if (!schema[key]!(value)) return null;
    out[key] = Array.isArray(value) ? [...value] : value;
  }
  return out;
}

function askSchema(kind: unknown): Record<string, Check> | null {
  return isApprovalKind(kind) ? { ...ASK_BASE, ...APPROVAL_SCHEMAS[kind] } : null;
}

/** A pending ask (kind, askId and the kind's fields, nothing else), or null. */
export function parseApprovalAsk(raw: unknown): ApprovalAsk | null {
  const schema = isPlainObject(raw) ? askSchema(raw.kind) : null;
  return schema ? (pick(raw, schema) as ApprovalAsk | null) : null;
}

/** A full approval payload, strictly checked, or null. */
export function parseApproval(raw: unknown): ApprovalPayload | null {
  const schema = isPlainObject(raw) ? askSchema(raw.kind) : null;
  return schema ? (pick(raw, { ...COMMON, ...schema }) as ApprovalPayload | null) : null;
}

/** `{payload, signer, sig}` with a valid payload and well-formed key and signature. No crypto. */
export function parseSignedApproval(raw: unknown): SignedApproval | null {
  const outer = pick(raw, { payload: isPlainObject, signer: key32, sig: b64(64) });
  if (!outer) return null;
  const payload = parseApproval(outer.payload);
  return payload ? { payload, signer: outer.signer as string, sig: outer.sig as string } : null;
}

/** The ask part of a payload: what must equal the pending ask. */
export function approvalAskOf(payload: ApprovalPayload): ApprovalAsk {
  const { v: _v, host: _h, boot: _b, decision: _d, expiresAt: _e, nonce: _n, ...ask } = payload;
  return ask as ApprovalAsk;
}

/** The exact bytes signed after the `sideboard-approval/v1\n` line. */
export function approvalMessage(payload: ApprovalPayload): Uint8Array {
  return utf8(canonicalJson(payload));
}

export function newApprovalNonce(): string {
  return toB64url(cloudRandomBytes(APPROVAL_NONCE_BYTES));
}

export type MakeApprovalInput = {
  ask: ApprovalAsk;
  host: string;
  boot: string;
  decision: ApprovalDecision;
  /** When the device answers (epoch ms); `expiresAt` counts from here. */
  now: number;
  /** Defaults to (and may not exceed) `MAX_APPROVAL_TTL_MS`. */
  ttlMs?: number;
};

/** Build an answer to `ask` with a fresh nonce. Throws on any invalid field. */
export function makeApproval(input: MakeApprovalInput): ApprovalPayload {
  const ttl = input.ttlMs ?? MAX_APPROVAL_TTL_MS;
  if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > MAX_APPROVAL_TTL_MS) {
    throw new Error(`approval ttl must be 1..${MAX_APPROVAL_TTL_MS} ms`);
  }
  const ask = parseApprovalAsk(input.ask);
  if (!ask) throw new Error('invalid approval ask');
  const payload = parseApproval({
    ...ask,
    v: APPROVAL_VERSION,
    host: input.host,
    boot: input.boot,
    decision: input.decision,
    expiresAt: input.now + ttl,
    nonce: newApprovalNonce(),
  });
  if (!payload) throw new Error('invalid approval payload');
  return payload;
}

/** Sign a payload with the device's enrolled key. Throws if the payload is not canonical-schema valid. */
export function signApproval(secretKey: string, payload: ApprovalPayload): SignedApproval {
  const parsed = parseApproval(payload);
  if (!parsed) throw new Error('invalid approval payload');
  return {
    payload: parsed,
    signer: publicKeyFor(secretKey),
    sig: signLine(secretKey, LINE_PREFIX.approval, approvalMessage(parsed)),
  };
}

/** Shape plus signature, no context. Null for anything malformed or forged. */
export function verifyApproval(raw: unknown): SignedApproval | null {
  const signed = parseSignedApproval(raw);
  if (!signed) return null;
  return verifyLine(signed.signer, LINE_PREFIX.approval, approvalMessage(signed.payload), signed.sig) ? signed : null;
}

export type ApprovalRejection =
  | 'malformed'
  | 'bad-signature'
  | 'locked'
  | 'other-host'
  | 'signer-not-enrolled'
  | 'other-boot'
  | 'expired'
  | 'expiry-too-far'
  | 'nonce-used'
  | 'bad-pending'
  | 'ask-mismatch';

export type ApprovalCheckContext = {
  /** The owner's computed revocation-log state. */
  state: LogState;
  /** This host's identity key and current boot. */
  host: string;
  boot: string;
  now: number;
  /** True when this nonce was already consumed by a committed answer. */
  nonceUsed: (nonce: string) => boolean;
  /** The pending ask this answer is for. */
  pending: ApprovalAsk;
};

export type ApprovalCheckResult =
  | { ok: true; decision: ApprovalDecision; payload: ApprovalPayload; signer: string }
  | { ok: false; reason: ApprovalRejection };

/**
 * The owner's check (§19.1 R5): a valid signature by a device that is enrolled
 * and not removed; `host` and `boot` current; `expiresAt` in the future and no
 * more than the 10-minute window ahead; the nonce unused; and every ask field
 * equal to the pending ask. Never throws. Does not consume the nonce.
 */
export function checkApproval(raw: unknown, ctx: ApprovalCheckContext): ApprovalCheckResult {
  const fail = (reason: ApprovalRejection): ApprovalCheckResult => ({ ok: false, reason });
  const parsed = parseSignedApproval(raw);
  if (!parsed) return fail('malformed');
  const signed = verifyApproval(parsed);
  if (!signed) return fail('bad-signature');
  const { payload, signer } = signed;
  if (ctx.state.locked) return fail('locked');
  if (payload.host !== ctx.host || ctx.state.host !== ctx.host) return fail('other-host');
  if (!ctx.state.enrolled.includes(signer) || ctx.state.removed.includes(signer)) return fail('signer-not-enrolled');
  if (payload.boot !== ctx.boot) return fail('other-boot');
  if (payload.expiresAt <= ctx.now) return fail('expired');
  if (payload.expiresAt - ctx.now > MAX_APPROVAL_TTL_MS + APPROVAL_CLOCK_SKEW_MS) return fail('expiry-too-far');
  if (ctx.nonceUsed(payload.nonce)) return fail('nonce-used');
  const pending = parseApprovalAsk(ctx.pending);
  if (!pending) return fail('bad-pending');
  if (canonicalJson(approvalAskOf(payload)) !== canonicalJson(pending)) return fail('ask-mismatch');
  return { ok: true, decision: payload.decision, payload, signer };
}

// --- audit-continue (§19.1 R1) -----------------------------------------------------

export type AuditHead = { seq: number; hash: string };
/**
 * `shorter` and `diverged` are the chain-break reasons; `corrupt` is a
 * host-side entry whose body does not hash (`audit-break`), which carries the
 * same restrictions and so the same way to continue.
 */
export type AuditContinueReason = 'shorter' | 'diverged' | 'corrupt';

export type AuditContinueBody = {
  kind: 'audit-continue';
  host: string;
  boot: string;
  reason: AuditContinueReason;
  clientHead: AuditHead;
  hostHead: AuditHead;
  /** When the person chose Continue anyway (epoch ms). */
  at: number;
};

export type SignedAuditContinue = { body: AuditContinueBody; signer: string; sig: string };

const HEAD: Record<keyof AuditHead, Check> = { seq: posInt, hash: sha256 };
const head: Check = (v) => pick(v, HEAD) !== null;

const AUDIT_CONTINUE: Record<keyof AuditContinueBody, Check> = {
  kind: (v) => v === 'audit-continue',
  host: key32,
  boot: key32,
  reason: oneOf('shorter', 'diverged', 'corrupt'),
  clientHead: head,
  hostHead: head,
  at: posInt,
};

export function parseAuditContinue(raw: unknown): AuditContinueBody | null {
  const body = pick(raw, AUDIT_CONTINUE);
  if (!body) return null;
  return {
    ...(body as AuditContinueBody),
    clientHead: pick(body.clientHead, HEAD) as AuditHead,
    hostHead: pick(body.hostHead, HEAD) as AuditHead,
  };
}

export function parseSignedAuditContinue(raw: unknown): SignedAuditContinue | null {
  const outer = pick(raw, { body: isPlainObject, signer: key32, sig: b64(64) });
  if (!outer) return null;
  const body = parseAuditContinue(outer.body);
  return body ? { body, signer: outer.signer as string, sig: outer.sig as string } : null;
}

/**
 * Sign the acknowledgement with the device's enrolled key, in the approval
 * domain. Its `kind` is never an approval kind, so it cannot pass as one.
 */
export function signAuditContinue(secretKey: string, body: AuditContinueBody): SignedAuditContinue {
  const parsed = parseAuditContinue(body);
  if (!parsed) throw new Error('invalid audit-continue body');
  return {
    body: parsed,
    signer: publicKeyFor(secretKey),
    sig: signLine(secretKey, LINE_PREFIX.approval, utf8(canonicalJson(parsed))),
  };
}

export type AuditContinueResult =
  | { ok: true; body: AuditContinueBody }
  | { ok: false; reason: 'malformed' | 'wrong-signer' | 'bad-signature' };

/**
 * Strict shape, the expected signer, and the signature. The host still checks
 * `host`, `boot`, the signer's enrollment and that `hostHead` is in its spine.
 * Never throws.
 */
export function verifyAuditContinue(publicKey: string, raw: unknown): AuditContinueResult {
  const signed = parseSignedAuditContinue(raw);
  if (!signed) return { ok: false, reason: 'malformed' };
  if (signed.signer !== publicKey) return { ok: false, reason: 'wrong-signer' };
  const good = verifyLine(publicKey, LINE_PREFIX.approval, utf8(canonicalJson(signed.body)), signed.sig);
  return good ? { ok: true, body: signed.body } : { ok: false, reason: 'bad-signature' };
}
