/**
 * `sideboard cloud records` (docs/system/self-hosted-cloud.md §9.1): what this
 * Mac already holds about its cloud, for a person or a script.
 *
 * It only reads `state.json` and `stack.toml`: no provider or relay call, no
 * write, no bootstrap, and not `client-key.json` (opening it can ask the
 * Keychain). The output is built field by field: nothing from the state file
 * is copied through, so a new field there stays out until it is listed here.
 */
import { existsSync } from 'node:fs';
import { AUDIT_GENESIS, auditBreakIndex, type AuditEntry } from '../audit-log.js';
import { AUDIT_BREAK_TEXT, type CloudClientState } from '../client/client-state.js';
import { isPublicKey, pairingCode } from '../keys.js';
import { macCloudDir, macCloudStatePath, readMacCloudState, type MacCloudState } from '../mac-state.js';
import { computeLogState, parseLogEntry, type AddClientTarget, type LogEntry } from '../revocation-log.js';
import { readStackConfig } from '../stack-config.js';

export const RECORDS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** `current` is the only good one: the rest say why the copy cannot be taken as the cloud's history up to now. */
export type CloudRecordsStatus = 'current' | 'stale' | 'missing' | 'not-verified' | 'unreadable';

type Value = string | number | boolean | string[];

export type CloudRecordsEntry = {
  seq: number;
  time: string | null;
  event: string;
  hash: string;
  data: Record<string, Value>;
  /** How many of the entry's details are not shown here (free text, or not on the list). */
  withheld: number;
};

export type CloudRecords = {
  status: CloudRecordsStatus;
  message: string;
  /**
   * `host`: the cloud host the copy came from (an id in `hosts`), when recorded. `lastSyncedAt` is null while
   * another cloud host is the current one. `seq` numbers belong to one host, so a script keeps `host` with `since`.
   */
  copy: { host: string | null; lastSyncedAt: string | null; ageSeconds: number | null; maxAgeSeconds: number; newestSeq: number | null };
  chain: {
    verified: boolean;
    problem: string | null;
    /** The first entry that does not hold, when one is known. */
    at: number | null;
    /** The copy starts after this entry (0: from the beginning). */
    startsAfter: number;
    /** Entries the cloud host no longer had when this Mac synced. */
    gaps: { fromSeq: number; toSeq: number }[];
    /** Copies set aside with "Continue anyway", with the host each was set aside against. Their entries are not listed. */
    earlierCopies: { againstHost: string | null; setAsideAt: string | null; entries: number }[];
  };
  since: number;
  /** After `since`, oldest first; only entries that verify. */
  entries: CloudRecordsEntry[];
  stack: { name: string; release: string; provider: string; flyOrg: string; region: string } | null;
  /**
   * `state: 'unavailable'`: this Mac cannot check that host's owner (it keeps the anchor of one approval, the
   * latest), so `locked` and its devices' `owner` and `removed` are null. `approvedAt`: when the approval finished.
   */
  hosts: { id: string; current: boolean; relayDeviceId: string | null; relayOrigin: string | null; approvedAt: string | null; state: 'known' | 'unavailable'; locked: boolean | null }[];
  devices: { id: string; label: string; host: string; owner: boolean | null; removed: boolean | null; thisMac: boolean | null }[];
};

/**
 * Audit details that may be shown: names, ids, counts and outcomes. Free text
 * (errors, reasons written as sentences with values in them, paths, calls) is not listed.
 */
const FIELDS = new Set(
  ('added app askId attempts automation base boot bundle by cap cents chats client code connectorGrantsRevoked count counted dailyCreates decision device deviceId ' +
    'envFiles files grant headSha hold hours id identity kind launch local lockIds locked logHash machine machines machinesStopped max maxMinutes mcp method minutes mode ' +
    'more name names on op opId outcome owner pr principal project projects quiet reason refs relay repo result running scopes seq seqs server service shared slug source sprite ' +
    'state status total tool tunnelClosed upstreamRevocations vaultDeleted vendor verified version withheld workspace').split(' '),
);
/** Fields that hold a device or host public key: shown as the same short id as `hosts` and `devices`. */
const KEY_FIELDS = new Set(['by', 'client', 'device', 'identity', 'owner']);
/** The known vendors' token shapes: a value that looks like one is left out whatever field holds it. */
const TOKEN_SHAPE =
  /(^|[^A-Za-z0-9])(sk-|sk_(live|test)_|rk_live_|gh[pousr]_|github_pat_|glpat-|xox[abposr]-|xapp-|fm[12]_|FlyV1|AKIA[0-9A-Z]{12}|ASIA[0-9A-Z]{12}|AIza|sbp_|sb_secret_|vc[pkiar]_|lin_(api|oauth)_|npm_|Bearer |eyJ[A-Za-z0-9_-]{8,}\.|-----BEGIN)/;
/** An id or a name: one token, no spaces. */
const ID_SHAPE = /^[A-Za-z0-9_][A-Za-z0-9_.:@/-]{0,127}$/;
/** A short phrase of lowercase words, which the host's fixed reasons are. */
const PHRASE_SHAPE = /^(?=.{1,80}$)[a-z0-9’'-]{1,20}( [a-z0-9’'-]{1,20})*$/;
const EVENT_SHAPE = /^[a-z][a-z0-9-]{0,60}$/;

const text = (v: unknown, max = 128): string => (typeof v === 'string' && !TOKEN_SHAPE.test(v) ? v.slice(0, max) : '');
const iso = (ms: unknown): string | null => (typeof ms === 'number' && ms > 0 && ms < 8.64e15 ? new Date(ms).toISOString() : null);
const shortId = (key: unknown): string | null => (isPublicKey(key) ? pairingCode(key) : null);
/** A position or count from the state file, or null: nothing else from those fields is shown. */
const count = (v: unknown): number | null => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);

function safeString(field: string, v: unknown): string | null {
  if (typeof v !== 'string' || TOKEN_SHAPE.test(v)) return null;
  if (KEY_FIELDS.has(field) && isPublicKey(v)) return pairingCode(v);
  if (ID_SHAPE.test(v)) return v;
  return field === 'reason' && PHRASE_SHAPE.test(v) ? v : null;
}

function shown(entry: AuditEntry): CloudRecordsEntry {
  const data: Record<string, Value> = {};
  let withheld = 0;
  for (const [field, raw] of Object.entries(entry.data ?? {})) {
    if (raw === null) continue;
    let value: Value | null = null;
    if (FIELDS.has(field)) {
      if (typeof raw === 'number' || typeof raw === 'boolean') value = raw;
      else if (Array.isArray(raw)) {
        const items = raw.map((item) => safeString(field, item));
        value = items.every((item) => item !== null) ? (items as string[]) : null;
      } else value = safeString(field, raw);
    }
    if (value === null) withheld++;
    else data[field] = value;
  }
  const event = typeof entry.event === 'string' && EVENT_SHAPE.test(entry.event) ? entry.event : 'unrecognized';
  return { seq: entry.seq, time: iso(entry.time), event, hash: text(entry.hash, 43), data, withheld };
}

type Checked = { good: AuditEntry[]; problem: string | null; at: number | null };

/** The copy's chain from its start, across the recorded gaps, up to the newest position the last sync reached. */
function checkChain(client: MacCloudState['client']): Checked {
  const good: AuditEntry[] = [];
  const positions = [client.auditRoot?.seq ?? 0, client.auditTip?.seq ?? 0, ...client.auditGaps.flatMap((g) => [g.fromSeq, g.toSeq])];
  if (positions.some((p) => count(p) === null)) return { good, problem: 'This Mac’s record of where its copy starts and ends is malformed.', at: null };
  let seq = client.auditRoot?.seq ?? 0;
  // Null after a gap: the bodies in it are gone, so the next entry's link cannot be checked.
  let hash: string | null = client.auditRoot?.hash ?? AUDIT_GENESIS;
  const skipGaps = () => {
    for (;;) {
      const gap = client.auditGaps.find((g) => g.fromSeq === seq + 1 && g.toSeq >= g.fromSeq);
      if (!gap) return;
      seq = gap.toSeq;
      hash = null;
    }
  };
  for (const entry of client.audit) {
    skipGaps();
    let holds = false;
    try {
      holds = auditBreakIndex([entry], { seq, hash: hash ?? entry.prev }) === -1;
    } catch {
      // An entry that cannot be hashed does not hold.
    }
    if (!holds) return { good, problem: `Entry ${seq + 1} of this Mac’s copy was changed or is missing.`, at: seq + 1 };
    good.push(entry);
    ({ seq, hash } = entry);
  }
  skipGaps();
  const tip = client.auditTip;
  const reached = tip ? tip.seq === seq && (hash === null || tip.hash === hash) : client.audit.length === 0;
  if (!reached) return { good, problem: 'This Mac’s copy does not end where its last sync did: entries are missing or were changed.', at: seq + 1 };
  return { good, problem: null, at: null };
}

const BREAK_REASON = {
  shorter: 'The cloud host’s history is shorter than this Mac’s copy.',
  diverged: 'The cloud host’s history differs from this Mac’s copy.',
  corrupt: 'An entry did not hash or link when it was checked.',
} as const;

/** The cloud host this Mac is set up with now: the pinned one, or the one `deploy` just read. */
function currentHost(state: MacCloudState): string | null {
  return state.client.pinnedHostKey ?? (state.relay ? state.execKey : undefined) ?? null;
}

/** The devices a host's log names, for a host whose owner cannot be checked: nothing is said about their standing. */
function namedDevices(log: LogEntry[], host: string): [string, string][] {
  const own = log.filter((e) => e.host === host);
  const owners = new Set(own.filter((e) => e.kind === 'owner-bound').map((e) => e.device));
  const named = new Map<string, string>([...owners].map((device) => [device, '']));
  for (const e of own) {
    if (e.kind !== 'add-client' || !owners.has(e.device)) continue;
    const target = e.target as AddClientTarget;
    named.set(target.client, target.label);
  }
  return [...named];
}

function machines(state: MacCloudState): Pick<CloudRecords, 'hosts' | 'devices'> {
  const client = state.client;
  const log = client.log.map((e) => parseLogEntry(e)).filter((e): e is LogEntry => e !== null);
  const current = currentHost(state);
  const keys = [...new Set([current, state.execKey, ...log.map((e) => e.host), ...client.auditEvidence.map((e) => e.host)])].filter(isPublicKey);
  const mac = log.find((e) => e.id === state.ownerBound?.entryId)?.device ?? null;
  let relayOrigin: string | null = null;
  try {
    // The origin only: a relay URL of the person's own could carry a sign-in.
    relayOrigin = state.relay ? new URL(state.relay.origin).origin : null;
  } catch {
    // not a URL
  }
  const hosts: CloudRecords['hosts'] = [];
  const devices: CloudRecords['devices'] = [];
  for (const key of keys) {
    const host = pairingCode(key);
    const isCurrent = key === current;
    // The bootstrap key is the latest approval's. An earlier host's owner-bound does not pass it.
    const computed = client.bootstrapKey ? computeLogState(log, { host: key, bootstrapKeys: new Set([client.bootstrapKey]), applied: new Set(client.applied) }) : null;
    const st = computed?.owner ? computed : null;
    hosts.push({
      id: host,
      current: isCurrent,
      relayDeviceId: isCurrent ? text(state.relay?.deviceId) || null : null,
      relayOrigin: isCurrent ? relayOrigin : null,
      approvedAt: isCurrent ? iso(state.approvedAt) : null,
      state: st ? 'known' : 'unavailable',
      locked: st ? st.locked : null,
    });
    for (const [device, label] of st ? Object.entries(st.labels) : namedDevices(log, key)) {
      const id = shortId(device);
      if (!id) continue;
      devices.push({ id, label: text(label, 80), host, owner: st ? device === st.owner : null, removed: st ? st.removed.includes(device) : null, thisMac: mac ? device === mac : null });
    }
  }
  return { hosts, devices };
}

export function cloudRecords(input: { dir?: string; since?: number; maxAgeMs?: number; now?: number } = {}): CloudRecords {
  const dir = input.dir ?? macCloudDir();
  const since = input.since ?? 0;
  const maxAgeMs = input.maxAgeMs ?? RECORDS_MAX_AGE_MS;
  const now = input.now ?? Date.now();
  const empty: CloudRecords = {
    status: 'missing',
    message: 'This Mac holds nothing about a cloud.',
    copy: { host: null, lastSyncedAt: null, ageSeconds: null, maxAgeSeconds: Math.round(maxAgeMs / 1000), newestSeq: null },
    chain: { verified: false, problem: null, at: null, startsAfter: 0, gaps: [], earlierCopies: [] },
    since,
    entries: [],
    stack: null,
    hosts: [],
    devices: [],
  };
  let stack: CloudRecords['stack'] = null;
  try {
    const c = readStackConfig(dir, { teardown: true });
    if (c) stack = { name: text(c.name), release: text(c.release), provider: c.workspaces.provider, flyOrg: text(c.fly.org), region: text(c.fly.region) };
  } catch {
    // The parser's message quotes the file, so it is not repeated. `sideboard cloud plan` says what is wrong.
  }
  try {
    if (!existsSync(macCloudStatePath(dir))) return { ...empty, stack };
    const state = readMacCloudState(dir);
    const client: MacCloudState['client'] = state.client;
    const known = machines(state);
    const checked = checkChain(client);
    const brk: CloudClientState['auditBreak'] = client.auditBreak;
    const current = currentHost(state);
    const source = isPublicKey(client.auditHost) ? client.auditHost : null;
    // A sync time counts for the cloud host it was recorded with, never for a replacement.
    const syncedAt = current === null || source === current ? iso(client.auditSyncedAt) : null;
    const age = syncedAt ? Math.max(0, now - client.auditSyncedAt!) : null;
    const problem = brk ? (Object.hasOwn(BREAK_REASON, brk.reason) ? BREAK_REASON[brk.reason] : BREAK_REASON.corrupt) : checked.problem;
    const none = client.audit.length === 0;
    const replaced = current !== null && source !== null && source !== current;
    let status: CloudRecordsStatus = 'current';
    let message = 'The copy verifies and was synced recently.';
    if (problem) {
      status = 'not-verified';
      message = brk ? `${AUDIT_BREAK_TEXT} Review it in Sideboard on this Mac.` : problem;
      if (replaced) message += ' The copy is from an earlier cloud host.';
    } else if (none) {
      status = 'missing';
      message = client.auditGaps.length
        ? 'This Mac holds no entries of the audit history: the cloud host no longer had the ones in chain.gaps.'
        : 'This Mac has no copy of the cloud host’s audit history yet. Sideboard takes one when it connects to the cloud host.';
    } else if (replaced) {
      status = 'missing';
      message = 'This Mac has no copy from the current cloud host. The entries are from an earlier one. Sideboard takes a copy when it connects to the cloud host.';
    } else if (current === null) {
      status = 'stale';
      message = 'No cloud host is set up on this Mac now. The copy is from an earlier one.';
    } else if (age === null || age > maxAgeMs) {
      status = 'stale';
      message =
        age === null
          ? 'This Mac has not recorded when this cloud host’s copy was synced. Newer entries may be missing.'
          : `The copy was last synced ${Math.floor(age / 3_600_000)} hours ago. Newer entries may be missing. Sideboard syncs it when it connects to the cloud host.`;
    }
    return {
      status,
      message,
      copy: { ...empty.copy, host: shortId(source), lastSyncedAt: syncedAt, ageSeconds: age === null ? null : Math.round(age / 1000), newestSeq: none ? null : count(client.auditTip?.seq) },
      chain: {
        verified: !problem && !none,
        problem,
        at: brk ? count(brk.at) : checked.at,
        startsAfter: count(client.auditRoot?.seq) ?? 0,
        gaps: client.auditGaps.flatMap((g) => {
          const [fromSeq, toSeq] = [count(g.fromSeq), count(g.toSeq)];
          return fromSeq === null || toSeq === null ? [] : [{ fromSeq, toSeq }];
        }),
        earlierCopies: client.auditEvidence.map((e) => ({ againstHost: shortId(e.host), setAsideAt: iso(e.at), entries: e.copy.length })),
      },
      since,
      entries: checked.good.filter((e) => e.seq > since).map(shown),
      stack,
      ...known,
    };
  } catch {
    // Never the error's own text: a JSON parse error quotes what it read.
    return { ...empty, status: 'unreadable', message: 'This Mac’s cloud state file could not be read.', stack };
  }
}
