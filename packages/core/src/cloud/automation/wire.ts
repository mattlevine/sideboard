/**
 * Cloud automations (docs/system/cloud-automations-claims.md): what the owner
 * Mac and its cloud host say to each other about who fires what, inside the
 * sealed session.
 *
 * A due time is the host's alone. The Mac is told how far off it is and sends
 * it back only as the name of the occurrence, so clocks are never compared.
 */
import type { LeadStopReason } from '../lead/wire.js';

export type AutomationTimes = {
  /** The Mac is silent after this long without a beat, counted only while the host is connected. */
  silentMs: number;
  /** After a sleep notice or a restart it is silent after this long instead; after a quit, at once. */
  sleptSilentMs: number;
  /** An occurrence nobody claimed for this long is the host's, though the Mac is heard. */
  missedAfterMs: number;
  /** A beat this long after a grant that lists no run for it: the Mac never started. */
  notTakenMs: number;
  /** A claim ends this long after it was granted, whatever its holder says. */
  runLimitMs: number;
  /** How close together one automation may fire. */
  minIntervalMs: number;
  beatMs: number;
  /** How long the Mac waits to be told it may fire. */
  claimWaitMs: number;
  /** How long after a held or refused firing the Mac asks again. */
  retryMs: number;
};

export const AUTOMATION_TIMES: AutomationTimes = {
  silentMs: 5 * 60_000,
  sleptSilentMs: 2 * 60_000,
  missedAfterMs: 2 * 60_000,
  notTakenMs: 60_000,
  runLimitMs: 25 * 60_000,
  minIntervalMs: 5 * 60_000,
  beatMs: 15_000,
  claimWaitMs: 15_000,
  retryMs: 30_000,
};

/** `unknown`: cut off, so whether it ran to its end cannot be said. */
export type AutomationRunEnd = 'counted' | 'failed' | 'unknown';

/** A run the Mac has started, granted or not. */
export type AutomationRunReport = {
  run: string;
  id: string;
  /** The host's due time it fired; null when the Mac worked one out itself, or Run now. */
  due: number | null;
  manual?: true;
  /** How long ago it started, by the Mac's clock. */
  ago: number;
  /** Absent while it goes. */
  end?: AutomationRunEnd;
};

type FromMac = {
  /** This run of the Mac's app, and a number that rises with each message. */
  boot: string;
  seq: number;
  /** This app claims prompt automations before it fires them. Absent from one that does not know to. */
  prompts?: true;
};

/** Before firing. `due` is the occurrence; null for Run now. */
export type AutomationClaim = FromMac & { type: 'automation-claim'; run: string; id: string; due: number | null };

export type AutomationBeat = FromMac & { runs: AutomationRunReport[] } & (
    | { type: 'automation-beat' }
    | { type: 'automation-stopped'; reason: LeadStopReason }
  );

/** One automation as the host has it. `in` is how long until `due`, negative when it has passed. */
export type AutomationDue = { id: string; due: number | null; in: number | null; holder: 'mac' | 'cloud' | null };

/**
 * `held`: the claim is this run's. `ended`: it was, and ended without this run's
 * word. `done`: the host has its end. `open`: going, with no claim.
 */
export type AutomationRunState = { run: string; state: 'held' | 'ended' | 'done' | 'open' };

export type AutomationReply = {
  automations: AutomationDue[];
  runs: AutomationRunState[];
  /** To a claim only. `taken`: that occurrence is not the Mac's. `running`: an earlier run still holds it. */
  claim?: { granted: boolean; why?: 'taken' | 'running' };
};

/** The reply names its request: the session matches replies by type alone, and a late one must not answer the next. */
export const automationReplyType = (boot: string, seq: number): string => `automation-reply:${boot}-${seq}`;

export const MAX_AUTOMATION_RUNS = 500;
const MAX_AUTOMATIONS = 500;

const ID = /^[A-Za-z0-9_-]{1,100}$/;
const ENDS = new Set<AutomationRunEnd>(['counted', 'failed', 'unknown']);
const STATES = new Set<AutomationRunState['state']>(['held', 'ended', 'done', 'open']);

const isId = (v: unknown): v is string => typeof v === 'string' && ID.test(v);
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isDue = (v: unknown): v is number | null => v === null || isNumber(v);
const isFromMac = (m: Record<string, unknown>): boolean => isId(m.boot) && Number.isSafeInteger(m.seq);

const fromMac = (m: Record<string, unknown>): FromMac => ({ boot: m.boot as string, seq: m.seq as number, ...(m.prompts === true ? { prompts: true as const } : {}) });

/** The host's check of a claim: anything malformed is refused, never guessed at. */
export function parseAutomationClaim(value: unknown): AutomationClaim | null {
  const m = value as Record<string, unknown>;
  if (!m || !isFromMac(m) || !isId(m.run) || !isId(m.id) || !isDue(m.due)) return null;
  return { type: 'automation-claim', ...fromMac(m), run: m.run, id: m.id, due: m.due };
}

export function parseAutomationBeat(value: unknown): AutomationBeat | null {
  const m = value as Record<string, unknown>;
  if (!m || !isFromMac(m) || !Array.isArray(m.runs) || m.runs.length > MAX_AUTOMATION_RUNS) return null;
  const runs: AutomationRunReport[] = [];
  for (const row of m.runs as Array<Record<string, unknown> | null>) {
    if (!row || !isId(row.run) || !isId(row.id) || !isDue(row.due) || !isNumber(row.ago)) return null;
    const end = ENDS.has(row.end as AutomationRunEnd) ? (row.end as AutomationRunEnd) : undefined;
    runs.push({ run: row.run, id: row.id, due: row.due, ago: Math.max(0, row.ago), ...(row.manual === true ? { manual: true } : {}), ...(end ? { end } : {}) });
  }
  const from = { ...fromMac(m), runs };
  if (m.type === 'automation-beat') return { type: 'automation-beat', ...from };
  const reason = m.reason;
  if (m.type !== 'automation-stopped' || (reason !== 'sleep' && reason !== 'restart' && reason !== 'quit')) return null;
  return { type: 'automation-stopped', reason, ...from };
}

export function parseAutomationReply(value: unknown): AutomationReply {
  const m = (value ?? {}) as Record<string, unknown>;
  const list = (v: unknown, max: number) => (Array.isArray(v) ? (v as Array<Record<string, unknown> | null>).slice(0, max) : []);
  const automations = list(m.automations, MAX_AUTOMATIONS).flatMap((r): AutomationDue[] => {
    if (!r || !isId(r.id) || !isDue(r.due) || !isDue(r.in)) return [];
    return [{ id: r.id, due: r.due, in: r.in, holder: r.holder === 'mac' || r.holder === 'cloud' ? r.holder : null }];
  });
  const runs = list(m.runs, MAX_AUTOMATION_RUNS).flatMap((r): AutomationRunState[] =>
    r && isId(r.run) && STATES.has(r.state as AutomationRunState['state']) ? [{ run: r.run, state: r.state as AutomationRunState['state'] }] : [],
  );
  const claim = m.claim as { granted?: unknown; why?: unknown } | undefined;
  if (!claim) return { automations, runs };
  const why = claim.why === 'taken' || claim.why === 'running' ? claim.why : undefined;
  return { automations, runs, claim: { granted: claim.granted === true, ...(why ? { why } : {}) } };
}
