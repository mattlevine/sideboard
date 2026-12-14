import { canonicalJson, sha256B64url, utf8 } from './encoding.js';
import { bootstrapKeyPair, isPublicKey, publicKeyFor, SIGN_DOMAIN, signWith, verifySignature } from './keys.js';

/**
 * The revocation log (docs/system/self-hosted-cloud.md §2.7): a grow-only set
 * of entries, each signed by the person's device that wrote it. Every holder
 * (the cloud host, the relay, each client) merges copies by set union and
 * computes the same state from the whole set, so no replay of an older copy
 * can un-revoke, un-remove or unlock anything.
 *
 * Who may write what:
 * - `owner-bound`: the owner Mac, co-signed by the bootstrap key derived from
 *   the one-time owner secret. It names the owner.
 * - `add-client`: the owner only.
 * - `remove-client`: the owner (any client), or a client removing itself. It
 *   lists the removed device's entry ids the remover had merged; any other
 *   entry by that device does not count, whatever counter it claims.
 * - `revoke-secret`, `revoke-connector`, `lock`: any enrolled client.
 *
 * Kinds this code does not know (a later release's) are kept, merged and
 * synced like any other entry when an enrolled device signed them, but have no
 * effect on the state (§19.1 R3). That lets a new kind ship without a relay
 * redeploy, and keeps the effective hash equal on holders of different releases.
 */

export type KnownLogKind = 'owner-bound' | 'add-client' | 'remove-client' | 'revoke-secret' | 'revoke-connector' | 'lock';
/** A known kind, or one from a later release (lowercase, `a-z0-9-`). */
export type LogKind = KnownLogKind | (string & {});

export type OwnerBoundTarget = { bootstrap: string; bootstrapSig: string };
export type AddClientTarget = { client: string; label: string };
export type RemoveClientTarget = { client: string; upTo: number; ids: string[] };
export type RevokeSecretTarget = { secret: string; version: number };
/** An AI assistant's connector grant on the cloud host (§17.4). */
export type RevokeConnectorTarget = { grantId: string };
export type LockTarget = Record<string, never>;
/** The target of a kind this release does not know: kept verbatim, never interpreted. */
export type UnknownTarget = Record<string, unknown>;

export type LogTarget = OwnerBoundTarget | AddClientTarget | RemoveClientTarget | RevokeSecretTarget | RevokeConnectorTarget | LockTarget | UnknownTarget;

export type LogEntryBody = {
  v: 1;
  /** The cloud host identity key this entry is for. Entries never cross stacks. */
  host: string;
  /** Public key of the signing device. */
  device: string;
  /** That device's own monotonic counter. */
  counter: number;
  kind: LogKind;
  target: LogTarget;
  time: number;
};

export type LogEntry = LogEntryBody & { id: string; sig: string };

export const MAX_LOG_ENTRIES = 5000;
/** A removal lists every entry of the removed device it keeps; 4096 covers years of revocations from one phone. */
export const MAX_REMOVE_IDS = 4096;
const MAX_LABEL = 80;
const MAX_SECRET_ID = 128;
const MAX_GRANT_ID = 128;
/** An unknown kind's target, as canonical JSON. */
export const MAX_UNKNOWN_TARGET_BYTES = 2048;
const UNKNOWN_KIND_RE = /^[a-z][a-z0-9-]{0,39}$/;
const ID_RE = /^[A-Za-z0-9_-]{43}$/;

function bodyOf(entry: LogEntryBody): LogEntryBody {
  return {
    v: 1,
    host: entry.host,
    device: entry.device,
    counter: entry.counter,
    kind: entry.kind,
    target: entry.target,
    time: entry.time,
  };
}

function bodyBytes(body: LogEntryBody): Uint8Array {
  return utf8(canonicalJson(bodyOf(body)));
}

export function logEntryId(body: LogEntryBody): string {
  return sha256B64url(bodyBytes(body));
}

/** Sign a new entry with the device's enrolled key. */
export function signLogEntry(deviceSecretKey: string, body: Omit<LogEntryBody, 'v' | 'device'>): LogEntry {
  const draft: LogEntryBody = { ...body, v: 1, device: publicKeyFor(deviceSecretKey) };
  const parsed = parseLogEntry({ ...draft, id: 'x'.repeat(43), sig: '' }, { skipCrypto: true });
  if (!parsed) throw new Error(`invalid ${body.kind} entry`);
  // Sign the normalized target (sorted ids), so a parse of the signed entry hashes the same.
  const full: LogEntryBody = { ...draft, target: parsed.target };
  const id = logEntryId(full);
  return { ...bodyOf(full), id, sig: signWith(deviceSecretKey, SIGN_DOMAIN.log, bodyBytes(full)) };
}

/** The owner Mac's `owner-bound` entry, co-signed with the owner secret's bootstrap key. */
export function signOwnerBound(input: {
  ownerSecretKey: string;
  ownerSecret: string;
  host: string;
  counter: number;
  time: number;
}): LogEntry {
  const bootstrap = bootstrapKeyPair(input.ownerSecret);
  const owner = publicKeyFor(input.ownerSecretKey);
  const bootstrapSig = signWith(
    bootstrap.secretKey,
    SIGN_DOMAIN.ownerBound,
    utf8(canonicalJson({ host: input.host, owner })),
  );
  return signLogEntry(input.ownerSecretKey, {
    host: input.host,
    counter: input.counter,
    kind: 'owner-bound',
    target: { bootstrap: bootstrap.publicKey, bootstrapSig },
    time: input.time,
  });
}

export function ownerBoundBootstrapValid(entry: LogEntry): boolean {
  if (entry.kind !== 'owner-bound') return false;
  const target = entry.target as OwnerBoundTarget;
  return verifySignature(
    target.bootstrap,
    SIGN_DOMAIN.ownerBound,
    utf8(canonicalJson({ host: entry.host, owner: entry.device })),
    target.bootstrapSig,
  );
}

function str(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= max ? value : null;
}

function int(value: unknown, min: number): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min ? value : null;
}

function parseTarget(kind: LogKind, raw: unknown): LogTarget | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const t = raw as Record<string, unknown>;
  const keys = Object.keys(t).sort().join(',');
  switch (kind) {
    case 'owner-bound': {
      if (keys !== 'bootstrap,bootstrapSig' || !isPublicKey(t.bootstrap)) return null;
      const sig = str(t.bootstrapSig, 100);
      return sig ? { bootstrap: t.bootstrap, bootstrapSig: sig } : null;
    }
    case 'add-client': {
      const label = str(t.label, MAX_LABEL);
      if (keys !== 'client,label' || !isPublicKey(t.client) || !label) return null;
      return { client: t.client, label };
    }
    case 'remove-client': {
      const upTo = int(t.upTo, 0);
      if (keys !== 'client,ids,upTo' || !isPublicKey(t.client) || upTo === null) return null;
      if (!Array.isArray(t.ids) || t.ids.length > MAX_REMOVE_IDS) return null;
      if (!t.ids.every((id) => typeof id === 'string' && ID_RE.test(id))) return null;
      return { client: t.client, upTo, ids: [...new Set(t.ids as string[])].sort() };
    }
    case 'revoke-secret': {
      const secret = str(t.secret, MAX_SECRET_ID);
      const version = int(t.version, 1);
      if (keys !== 'secret,version' || !secret || version === null) return null;
      return { secret, version };
    }
    case 'revoke-connector': {
      const grantId = str(t.grantId, MAX_GRANT_ID);
      return keys === 'grantId' && grantId ? { grantId } : null;
    }
    case 'lock':
      return keys === '' ? {} : null;
    default:
      // A later release's kind: any JSON object within the size limit (integers only), kept as signed.
      try {
        return utf8(canonicalJson(t)).length <= MAX_UNKNOWN_TARGET_BYTES ? t : null;
      } catch {
        return null;
      }
  }
}

/** Kinds this release interprets (§19.1 R6 advertises them in the handshake). */
export const KNOWN_LOG_KINDS: readonly KnownLogKind[] = ['owner-bound', 'add-client', 'remove-client', 'revoke-secret', 'revoke-connector', 'lock'];
const KINDS = new Set<string>(KNOWN_LOG_KINDS);

/** True for a kind this release interprets. */
export function isKnownLogKind(kind: string): kind is KnownLogKind {
  return KINDS.has(kind);
}

/**
 * Shape check plus (unless `skipCrypto`) the id hash and the device signature.
 * Returns null for anything malformed, forged or from another key.
 */
export function parseLogEntry(raw: unknown, opts: { skipCrypto?: boolean } = {}): LogEntry | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const e = raw as Record<string, unknown>;
  if (e.v !== 1 || !isPublicKey(e.host) || !isPublicKey(e.device)) return null;
  if (typeof e.kind !== 'string' || !(KINDS.has(e.kind) || UNKNOWN_KIND_RE.test(e.kind))) return null;
  const kind: LogKind = e.kind;
  const counter = int(e.counter, 0);
  const time = int(e.time, 0);
  if (counter === null || time === null) return null;
  if (typeof e.id !== 'string' || !ID_RE.test(e.id) || typeof e.sig !== 'string') return null;
  const target = parseTarget(kind, e.target);
  if (!target) return null;
  const entry: LogEntry = { v: 1, host: e.host, device: e.device, counter, kind, target, time, id: e.id, sig: e.sig };
  if (opts.skipCrypto) return entry;
  if (logEntryId(entry) !== entry.id) return null;
  if (!verifySignature(entry.device, SIGN_DOMAIN.log, bodyBytes(entry), entry.sig)) return null;
  return entry;
}

/** Set union by id. Order is by id, so every holder serializes the same list. */
export function mergeLogs(...copies: ReadonlyArray<ReadonlyArray<LogEntry>>): LogEntry[] {
  const byId = new Map<string, LogEntry>();
  for (const copy of copies) for (const entry of copy) if (!byId.has(entry.id)) byId.set(entry.id, entry);
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** What a client signs to attest freshness: the hash of its merged set of ids. */
export function logHash(entries: ReadonlyArray<LogEntry>): string {
  const ids = [...new Set(entries.map((entry) => entry.id))].sort();
  return sha256B64url(utf8(`sideboard-cloud/v1/log-hash\n${ids.join('\n')}`));
}

export type LogRejection = { id: string; device: string; kind: LogKind; reason: string };

export type LogState = {
  host: string;
  owner: string | null;
  ownerConflict: boolean;
  /** Clients enrolled now (the owner included). */
  enrolled: string[];
  removed: string[];
  labels: Record<string, string>;
  /** `<secret>@<version>` */
  revoked: string[];
  /** Connector grant ids revoked (`revoke-connector`). */
  revokedConnectors: string[];
  locked: boolean;
  lockIds: string[];
  /** Entry ids that count toward the state. */
  valid: Set<string>;
  rejected: LogRejection[];
};

export type LogStateOptions = {
  host: string;
  /**
   * Bootstrap public keys this holder trusts for `owner-bound`: the key of the
   * owner secret `deploy` made. The cloud host knows it from its own secret;
   * the relay from the deploying Mac's enrollment (`device_enroll`); clients
   * from the owner Mac. There is no "any": a co-signature from a key the
   * claimant chose proves nothing.
   */
  bootstrapKeys: ReadonlySet<string>;
  /**
   * Revocation and lock entry ids the cloud host has applied (its signed
   * ledger's `applied` records). They stay in force whatever a later removal lists.
   */
  applied?: ReadonlySet<string>;
};

/**
 * The state every holder computes from the whole set. Entries are taken from
 * `entries` only after {@link parseLogEntry} accepted them.
 */
export function computeLogState(entries: ReadonlyArray<LogEntry>, opts: LogStateOptions): LogState {
  const rejected: LogRejection[] = [];
  const reject = (entry: LogEntry, reason: string) =>
    rejected.push({ id: entry.id, device: entry.device, kind: entry.kind, reason });
  const own = mergeLogs(entries).filter((entry) => {
    if (entry.host !== opts.host) {
      reject(entry, 'other host');
      return false;
    }
    return true;
  });

  const owners = new Set<string>();
  const ownerBoundIds: string[] = [];
  for (const entry of own) {
    if (entry.kind !== 'owner-bound') continue;
    const target = entry.target as OwnerBoundTarget;
    const knownBootstrap = opts.bootstrapKeys.has(target.bootstrap);
    if (!knownBootstrap || !ownerBoundBootstrapValid(entry)) {
      reject(entry, 'bootstrap not accepted');
      continue;
    }
    owners.add(entry.device);
    ownerBoundIds.push(entry.id);
  }
  const ownerConflict = owners.size > 1;
  const owner = owners.size === 1 ? [...owners][0]! : null;

  const valid = new Set<string>();
  const empty: LogState = {
    host: opts.host,
    owner: null,
    ownerConflict,
    enrolled: [],
    removed: [],
    labels: {},
    revoked: [],
    revokedConnectors: [],
    locked: false,
    lockIds: [],
    valid,
    rejected,
  };
  if (!owner) {
    for (const entry of own) if (entry.kind !== 'owner-bound') reject(entry, ownerConflict ? 'owner conflict' : 'no owner');
    return empty;
  }

  // A device's entries count only if every removal of it that counts listed
  // them. A removal counts only if it is itself counted when applied, so a
  // rejected entry has no effect. A revocation or lock the cloud host already
  // applied (its ledger's `applied` ids) stays in force whatever a later,
  // stale removal lists: nothing is ever un-revoked.
  const applied = opts.applied ?? new Set<string>();
  const allowedAfterRemoval = new Map<string, Set<string>>();
  const keptBy = (removal: LogEntry) => {
    const target = removal.target as RemoveClientTarget;
    const kept = new Set(target.ids);
    if (removal.device === target.client) kept.add(removal.id);
    return kept;
  };
  const narrow = (device: string, kept: Set<string>) => {
    const prior = allowedAfterRemoval.get(device);
    allowedAfterRemoval.set(device, prior ? new Set([...prior].filter((id) => kept.has(id))) : kept);
  };
  const counts = (entry: LogEntry) => {
    const allowed = allowedAfterRemoval.get(entry.device);
    if (!allowed || allowed.has(entry.id)) return true;
    return applied.has(entry.id) && isRevocation(entry.kind);
  };
  const byCounter = (a: LogEntry, b: LogEntry) => a.counter - b.counter || (a.id < b.id ? -1 : 1);
  const applySelfRemovals = (device: string) => {
    const own_ = own.filter((e) => e.kind === 'remove-client' && e.device === device && (e.target as RemoveClientTarget).client === device);
    for (const removal of own_.sort(byCounter)) if (counts(removal)) narrow(device, keptBy(removal));
  };

  // The owner can be removed only by itself.
  applySelfRemovals(owner);
  const ownerEntries = own.filter((e) => e.device === owner && counts(e));

  const enrolledEver = new Map<string, string>([[owner, 'Owner']]);
  for (const entry of ownerEntries) {
    if (entry.kind !== 'add-client') continue;
    const target = entry.target as AddClientTarget;
    if (!enrolledEver.has(target.client)) enrolledEver.set(target.client, target.label);
  }
  for (const entry of [...ownerEntries].sort(byCounter)) {
    const target = entry.target as RemoveClientTarget;
    if (entry.kind === 'remove-client' && target.client !== owner) narrow(target.client, keptBy(entry));
  }
  for (const device of enrolledEver.keys()) if (device !== owner) applySelfRemovals(device);

  let locked = false;
  const lockIds: string[] = [];
  const revoked = new Set<string>();
  const revokedConnectors = new Set<string>();
  for (const entry of own) {
    if (!enrolledEver.has(entry.device)) {
      if (entry.kind !== 'owner-bound') reject(entry, 'not enrolled');
      continue;
    }
    if (!counts(entry)) {
      reject(entry, 'device removed');
      continue;
    }
    const isOwner = entry.device === owner;
    switch (entry.kind) {
      case 'owner-bound':
        // Only an owner-bound whose bootstrap co-signature was accepted counts, even from the owner's key.
        if (!isOwner || !ownerBoundIds.includes(entry.id)) continue;
        break;
      case 'add-client':
        if (!isOwner) {
          reject(entry, 'only the owner adds clients');
          continue;
        }
        break;
      case 'remove-client': {
        const target = entry.target as RemoveClientTarget;
        if (!isOwner && target.client !== entry.device) {
          reject(entry, 'only the owner removes another client');
          continue;
        }
        break;
      }
      case 'revoke-secret': {
        const target = entry.target as RevokeSecretTarget;
        revoked.add(`${target.secret}@${target.version}`);
        break;
      }
      case 'revoke-connector':
        revokedConnectors.add((entry.target as RevokeConnectorTarget).grantId);
        break;
      case 'lock':
        locked = true;
        lockIds.push(entry.id);
        break;
      default:
        // A later release's kind from an enrolled device: kept and counted, with no effect here.
        break;
    }
    valid.add(entry.id);
  }

  const removed = [...enrolledEver.keys()].filter((device) => allowedAfterRemoval.has(device)).sort();
  const enrolled = [...enrolledEver.keys()].filter((device) => !allowedAfterRemoval.has(device)).sort();
  return {
    host: opts.host,
    owner,
    ownerConflict: false,
    enrolled,
    removed,
    labels: Object.fromEntries(enrolledEver),
    revoked: [...revoked].sort(),
    revokedConnectors: [...revokedConnectors].sort(),
    locked,
    lockIds,
    valid,
    rejected,
  };
}

/** Kinds a host applies once and that stay in force (its ledger's `applied` ids). */
export function isRevocation(kind: LogKind): boolean {
  return kind === 'revoke-secret' || kind === 'revoke-connector' || kind === 'lock';
}

/** True when `secret` at `version` is revoked. */
export function isSecretRevoked(state: LogState, secret: string, version: number): boolean {
  return state.revoked.includes(`${secret}@${version}`);
}

/**
 * The hash attestations and acknowledgements use: over the entries that count,
 * not every entry a holder happens to keep. A client that holds a refused entry
 * (a removed phone's late revoke) still agrees with the host.
 */
export function effectiveLogHash(entries: ReadonlyArray<LogEntry>, state: LogState): string {
  return logHash(entries.filter((e) => state.valid.has(e.id)));
}
