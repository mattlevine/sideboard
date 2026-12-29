/**
 * Who leads a workspace (docs/system/self-hosted-cloud.md §25.3, F11): what the
 * owner Mac and its cloud host say to each other inside the sealed session.
 *
 * The one rule everything else serves: **the Mac has paused a workspace before
 * the host can take it over.** The Mac's clock starts when it sent the last beat
 * the host answered; the host's starts when the last beat arrived, which is
 * later, and runs longer. Only elapsed time is compared, never one machine's
 * clock with the other's.
 */

export type LeadTimes = {
  /** The Mac pauses after this long without an answered beat. */
  pauseAfterMs: number;
  /** The host takes over after this long without a beat, counted only while it is connected. */
  takeoverAfterMs: number;
  /** After a sleep notice or a restart, the host takes over after this long instead. */
  stoppedTakeoverMs: number;
  beatMs: number;
  /** A failure to reach the host this soon after a launch or a wake does not count (`reach.ts`). */
  settleMs?: number;
  /** Work the cloud leads comes back once the Mac has been heard this long (30 s). */
  returnAfterMs?: number;
};

export const LEAD_TIMES: LeadTimes = {
  pauseAfterMs: 3 * 60_000,
  takeoverAfterMs: 5 * 60_000,
  stoppedTakeoverMs: 2 * 60_000,
  beatMs: 15_000,
};

export type Leader = 'mac' | 'cloud';

/** One workspace as the Mac describes it. `id` is the mirror list's workspace id. */
export type LeadClaim = {
  id: string;
  /** Chats with a turn running (or cut off by the quit this message reports): what a takeover continues. */
  running: string[];
  /**
   * The Mac fences this workspace under this leader number: the host may take
   * it over. Absent: never take it over.
   */
  armed?: number;
  /**
   * With `armed` and nothing running: the host's copy of this workspace is
   * current, so a message the person left may start it there.
   */
  ready?: true;
  /** With `armed` and nothing running: the person has not let the copy of an idle workspace's files be made. */
  noIdle?: true;
};

/** `sleep` and `restart` wait {@link LeadTimes.stoppedTakeoverMs}; `quit` continues at once. */
export type LeadStopReason = 'sleep' | 'restart' | 'quit';

export type LeadCommand = {
  /** This run of the Mac's app, and a number that rises with each message, so a late one is not taken as news. */
  boot: string;
  seq: number;
  workspaces: LeadClaim[];
} & ({ type: 'lead-beat' } | { type: 'lead-stopped'; reason: LeadStopReason });

export type LeadRow = {
  id: string;
  /** Rises at each handover. The Mac resumes only on the number it armed with. */
  epoch: number;
  leader: Leader;
  /** The host could continue this workspace now: the Mac may arm it. */
  armable: boolean;
  /**
   * Not now, and only because of a limit that passes by itself (`why` says
   * which): the Mac may arm it, and it is continued once the pool allows.
   */
  queued?: true;
  /** With `queued`: the hourly create limit is what it waits on, so no words about a slot freeing. */
  hourly?: true;
  /** Why it could not, in words for the person. */
  why?: string;
  /** When the cloud took over, by the host's clock. */
  since?: number;
  /** The cloud had the lead and ran nothing: turns paused on this number may go on. */
  resume?: number;
  /** A takeover that could not happen, and the chats it was for. */
  failed?: { why: string; chats: string[] };
  /** The cloud leads and has told its chats to go on, or may have. Until then a turn paused here waits: the lead may come back. */
  started?: boolean;
};

export type LeadState = { type: 'lead-state'; rid: string; workspaces: LeadRow[] };

export const MAX_LEAD_WORKSPACES = 2000;
export const MAX_LEAD_CHATS = 50;

const ID = /^[0-9a-f]{32}$/;
const CHAT = /^[A-Za-z0-9_-]{1,100}$/;

const isEpoch = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) > 0;

/** The host's check of a Mac's claims: anything malformed is dropped, never guessed at. */
export function parseLeadClaims(value: unknown): LeadClaim[] | null {
  if (!Array.isArray(value) || value.length > MAX_LEAD_WORKSPACES) return null;
  const out: LeadClaim[] = [];
  for (const row of value as Array<Record<string, unknown> | null>) {
    if (!row || typeof row.id !== 'string' || !ID.test(row.id) || !Array.isArray(row.running)) return null;
    const running = row.running.filter((c): c is string => typeof c === 'string' && CHAT.test(c)).slice(0, MAX_LEAD_CHATS);
    out.push({ id: row.id, running, ...(isEpoch(row.armed) ? { armed: row.armed } : {}), ...(row.ready === true ? { ready: true } : {}), ...(row.noIdle === true ? { noIdle: true } : {}) });
  }
  return out;
}

export function parseLeadState(value: unknown): LeadRow[] {
  const rows = (value as { workspaces?: unknown } | null)?.workspaces;
  if (!Array.isArray(rows)) return [];
  return rows.flatMap((r: Partial<LeadRow> | null): LeadRow[] => {
    if (!r || typeof r.id !== 'string' || !ID.test(r.id) || !isEpoch(r.epoch) || (r.leader !== 'mac' && r.leader !== 'cloud')) return [];
    return [
      {
        id: r.id,
        epoch: r.epoch,
        leader: r.leader,
        armable: r.armable === true,
        ...(r.queued === true ? { queued: true as const } : {}),
        ...(r.hourly === true ? { hourly: true as const } : {}),
        ...(typeof r.why === 'string' ? { why: r.why.slice(0, 200) } : {}),
        ...(typeof r.since === 'number' ? { since: r.since } : {}),
        ...(isEpoch(r.resume) ? { resume: r.resume } : {}),
        ...(r.started === true ? { started: true } : {}),
        ...(typeof r.failed?.why === 'string' && Array.isArray(r.failed.chats)
          ? { failed: { why: r.failed.why.slice(0, 300), chats: r.failed.chats.filter((c): c is string => typeof c === 'string' && CHAT.test(c)).slice(0, MAX_LEAD_CHATS) } }
          : {}),
      },
    ];
  });
}
