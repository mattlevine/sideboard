import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { sha256B64url, utf8 } from '../encoding.js';
import { ledgerFind, ledgerHasHead, mergeLedgers, verifyLedger, type Ledger } from '../host-ledger.js';
import type { RecoveryResult } from '../host/pool-adopt.js';
import { computeLogState, type LogEntry } from '../revocation-log.js';

/**
 * `deploy --recover`'s evidence (docs/system/self-hosted-cloud.md §18.5 steps
 * 1–3): the copies of the old host's ledger chain, their verification, the
 * inventory a verified chain gives, and the bundle that preserves them.
 */

/** Another client's copy, as it exports it: the ledger head it remembers, and optionally its log and a chain. */
export type ClientCopy = { label: string; device?: string; ledgerHead: { seq: number; head: string } | null; log?: LogEntry[]; ledger?: unknown };

export type EvidenceState = 'ok' | 'absent' | 'invalid' | 'unreadable';

/** One copy of the old host's ledger, as collected: its raw contents, or why it could not be read. */
export type EvidenceCopy = { source: string; raw: unknown; unreadable?: string };

/** One workspace the chain says this stack has: its create's `opId` and the Fly machine ids it was given. */
export type InventoryItem = { workspaceId: string; opId: string | null; machines: string[] };

export type Verification = {
  result: RecoveryResult;
  seq: number;
  head: string | null;
  /** `verified` only: the workspaces the chain says this stack created and did not remove, with their machine ids. */
  inventory: InventoryItem[];
  /** `ok`: a chain signed by the old key. `absent`: no such copy. `invalid` or `unreadable`: it exists, but is not usable evidence. */
  sources: { source: string; seq: number | null; valid: boolean; state: EvidenceState; note?: string }[];
  checkpoints: { source: string; seq: number; head: string; contained: boolean | null }[];
  divergence: { sources: [string, string]; seq: number } | null;
  /** Enrolled devices whose ledger checkpoint was not collected: with any, the result cannot be `verified`. */
  missingCheckpoints?: string[];
  /** The old host's volume exists but could not be read: evidence is missing, so the result cannot be `verified`. */
  volumeUnreadable?: string;
  /** Copies that exist but are invalid or unreadable: with any, the result cannot be `verified` (fail closed). */
  unusableEvidence?: string[];
};

/** Written once and never rewritten: retries resume from the progress file next to it (recover.ts). */
export type RecoveryBundle = {
  v: 1;
  stack: string;
  oldHost: { key: string; deviceId: string };
  at: number;
  verification: Verification;
  log: LogEntry[];
  /** Every valid chain by source (one when verified). */
  ledgers: { source: string; ledger: Ledger }[];
};

export const bundlePath = (dir: string, deviceId: string) => join(dir, 'recovery', `${deviceId.replace(/[^A-Za-z0-9_-]/g, '_')}.json`);

/**
 * Preserve the evidence (step 3): written exclusively, 0600. A bundle already
 * there is the original evidence and is never replaced: its hash is returned.
 */
export function writeBundleOnce(path: string, bundle: RecoveryBundle): { hash: string; created: boolean } {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  if (existsSync(path)) return { hash: sha256B64url(utf8(readFileSync(path, 'utf8'))), created: false };
  const body = `${JSON.stringify(bundle, null, 2)}\n`;
  writeFileSync(path, body, { mode: 0o600, flag: 'wx' });
  chmodSync(path, 0o600);
  return { hash: sha256B64url(utf8(body)), created: true };
}

export function readBundle(path: string): { bundle: RecoveryBundle; hash: string } {
  const body = readFileSync(path, 'utf8');
  return { bundle: JSON.parse(body) as RecoveryBundle, hash: sha256B64url(utf8(body)) };
}

/** The bundle, only if it is byte for byte what step 3 wrote (S2d review 7): recovery never acts on changed evidence. */
export function readVerifiedBundle(progress: { bundle: string; bundleHash: string }): RecoveryBundle {
  const { bundle, hash } = readBundle(progress.bundle);
  if (hash !== progress.bundleHash) throw new Error(`The recovery bundle at ${progress.bundle} changed after it was written (its hash no longer matches). Nothing more was done: put the original back, or start a new recovery.`);
  return bundle;
}

function firstDifference(a: Ledger, b: Ledger): number {
  const n = Math.min(a.seq, b.seq);
  for (let i = 0; i < n; i++) if (a.entries[i]!.hash !== b.entries[i]!.hash) return i + 1;
  return n + 1;
}

/** The workspaces a chain says exist, with their machine ids: `machine` creates and adoptions, less any removal. */
export function inventoryOf(ledger: Ledger): InventoryItem[] {
  const out = new Map<string, InventoryItem>();
  for (const e of ledgerFind(ledger, 'machine')) {
    const ws = String(e.data.workspace ?? '');
    if (!ws) continue;
    const op = e.data.op;
    const opId = typeof e.data.opId === 'string' && e.data.opId ? e.data.opId : null;
    const machine = typeof e.data.machine === 'string' && e.data.machine ? e.data.machine : null;
    if (op === 'create' || op === 'created' || op === 'adopt') {
      const item = out.get(ws) ?? { workspaceId: ws, opId: null, machines: [] };
      item.opId ??= opId;
      if (machine && (op === 'created' || op === 'adopt') && !item.machines.includes(machine)) item.machines.push(machine);
      out.set(ws, item);
    }
    if (op === 'destroy' || op === 'archive') out.delete(ws);
  }
  return [...out.values()];
}

/**
 * Step 2. Every copy must verify against the old key; valid copies must not
 * diverge; the chain must reach and contain every remembered checkpoint.
 * **Fail closed:** a copy that exists but is invalid (unparsable, truncated,
 * not signed by the old key) or unreadable is missing evidence, so the
 * result is never `verified` with one (S2d review, third pass). Only a copy
 * that does not exist at all is left out.
 */
export function verifyEvidence(oldKey: string, copies: EvidenceCopy[], checkpoints: { source: string; seq: number; head: string }[]): Verification & { ledgers: { source: string; ledger: Ledger }[] } {
  const out = verifyCopies(oldKey, copies, checkpoints);
  const unusable = out.sources.filter((s) => s.state === 'invalid' || s.state === 'unreadable').map((s) => `${s.source}: ${s.note ?? s.state}`);
  if (unusable.length === 0) return out;
  return { ...out, unusableEvidence: unusable, ...(out.result === 'verified' ? { result: 'unavailable' as const, inventory: [], ledgers: out.ledgers } : {}) };
}

function verifyCopies(oldKey: string, copies: EvidenceCopy[], checkpoints: { source: string; seq: number; head: string }[]): Verification & { ledgers: { source: string; ledger: Ledger }[] } {
  const sources: Verification['sources'] = [];
  const valid: { source: string; ledger: Ledger }[] = [];
  for (const c of copies) {
    if (c.unreadable) {
      sources.push({ source: c.source, seq: null, valid: false, state: 'unreadable', note: c.unreadable });
      continue;
    }
    if (c.raw === null || c.raw === undefined) {
      sources.push({ source: c.source, seq: null, valid: false, state: 'absent', note: 'no copy' });
      continue;
    }
    let parsed: unknown = c.raw;
    try {
      if (typeof c.raw === 'string') parsed = JSON.parse(c.raw);
    } catch {
      sources.push({ source: c.source, seq: null, valid: false, state: 'invalid', note: 'not valid JSON (truncated or corrupt)' });
      continue;
    }
    const ledger = verifyLedger(parsed, oldKey);
    sources.push({ source: c.source, seq: ledger?.seq ?? null, valid: Boolean(ledger), state: ledger ? 'ok' : 'invalid', ...(ledger ? {} : { note: 'not a chain signed by the old host key' }) });
    if (ledger) valid.push({ source: c.source, ledger });
  }
  const base = { sources, ledgers: valid };
  let chain: { source: string; ledger: Ledger } | null = null;
  for (const v of valid) {
    if (!chain) {
      chain = v;
      continue;
    }
    const merged = mergeLedgers(chain.ledger, v.ledger);
    if (merged === 'diverged') {
      const checks = checkpoints.map((c) => ({ ...c, contained: null }));
      return { ...base, result: 'diverged', seq: chain.ledger.seq, head: null, inventory: [], checkpoints: checks, divergence: { sources: [chain.source, v.source], seq: firstDifference(chain.ledger, v.ledger) } };
    }
    chain = merged === v.ledger ? v : chain;
  }
  const checks: Verification['checkpoints'] = checkpoints.map((c) => ({ ...c, contained: chain && chain.ledger.seq >= c.seq ? ledgerHasHead(chain.ledger, c) : null }));
  if (!chain) return { ...base, result: 'unavailable', seq: 0, head: null, inventory: [], checkpoints: checks, divergence: null };
  // A longer chain without a remembered (seq, head) is diverged, however long it is.
  const conflict = checks.find((c) => c.contained === false);
  if (conflict) return { ...base, result: 'diverged', seq: chain.ledger.seq, head: chain.ledger.head, inventory: [], checkpoints: checks, divergence: { sources: [chain.source, conflict.source], seq: conflict.seq } };
  // No chain reaches the newest head a client attested.
  if (checks.some((c) => c.contained === null)) return { ...base, result: 'unavailable', seq: chain.ledger.seq, head: chain.ledger.head, inventory: [], checkpoints: checks, divergence: null };
  return { ...base, ledgers: [chain], result: 'verified', seq: chain.ledger.seq, head: chain.ledger.head, inventory: inventoryOf(chain.ledger), checkpoints: checks, divergence: null };
}

/**
 * Enrolled devices (from the merged revocation log) other than this Mac whose
 * ledger checkpoint was not collected. Without a device's checkpoint, a chain
 * cannot be shown to contain what that device remembers, so the result is not
 * `verified` (S2d review 4): the person supplies each one (`--checkpoints`), or
 * adopts machines by hand.
 */
export function enrolledWithoutCheckpoint(log: LogEntry[], opts: { host: string; bootstrapKey: string | null; me: string; collected: string[] }): string[] {
  const state = computeLogState(log, { host: opts.host, bootstrapKeys: new Set(opts.bootstrapKey ? [opts.bootstrapKey] : []), applied: new Set() });
  return state.enrolled.filter((k) => k !== opts.me && !opts.collected.includes(k)).map((k) => `${state.labels[k] ?? 'device'} (${k.slice(0, 12)}…)`);
}

export function mergeLogs(...logs: (LogEntry[] | undefined)[]): LogEntry[] {
  const byId = new Map<string, LogEntry>();
  for (const log of logs) for (const e of log ?? []) if (e && typeof e.id === 'string' && !byId.has(e.id)) byId.set(e.id, e);
  return [...byId.values()];
}
