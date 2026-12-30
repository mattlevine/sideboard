/**
 * What a prompt run's workspace is given before its turn and gives back after
 * it (docs/system/cloud-automations-prompts.md). Both go over the control
 * channel in parts: a `prompt-run` frame has no room for files. The host sends
 * the bundle as `run-files`, names it in `prompt-run`, and asks for the return
 * as `run-return`, before the machine stops.
 *
 * **The record run** comes between the two where `recordRunAsk` says so: the
 * approved command alone, with no agent, to learn which database queries it
 * sends. The host sends `run-record` after the bundle. The workspace resets the
 * checkout; still at `recorded`, it answers `ran: false` and starts nothing.
 * Otherwise it lays the bundle out, answers, and runs `uses.command` in
 * `uses.folder` as the command's own user, with no agent process alive and the
 * environment of a {@link RECORD_LAUNCH} launch. It posts nothing and keeps
 * nothing the command wrote: the state set is laid again from the bundle before
 * the turn. The host asks `run-return` with `of: 'record'` until the answer is
 * not `pending`, reads it with `parseRecordReturn`, and takes the queries from
 * its own proxy, never from the machine. The `prompt-run` that follows does not
 * move the checkout from the commit of that answer.
 */
import { parseRunUses, runFilesProblem } from '../automation/run-uses-spec.js';
import type { RunUses } from '../automation/run-uses.js';
import type { AutomationFile, AutomationRunResult } from '../automation/types.js';
import { sha256B64url, utf8 } from '../encoding.js';

/**
 * Characters in one frame. The channel's cap of 1 MiB is in bytes: a character
 * is at most three in UTF-8, so a full part and its frame stay under it.
 */
export const RUN_PART_CHARS = 300_000;
/** Source and state at their caps, as base64, with room to spare. */
export const RUN_PARTS_MAX = 64;

export interface RunBundle {
  v: 2;
  run: string;
  /** The Mac's home folder. */
  home: string;
  uses: RunUses;
  /** Source and instruction files as `source`, then the state set as `state`. */
  files: AutomationFile[];
}

/** The approved command's run, as its own user recorded it. */
export type RunCommandRecord = Pick<AutomationRunResult, 'attempts' | 'quiet' | 'counted'>;

export interface RunReturn {
  v: 2;
  run: string;
  /** The state files after a turn that counted; null when it did not. */
  state: AutomationFile[] | null;
  /** Null: there is no command, or it did not run. */
  command: RunCommandRecord | null;
  /** Paths under the Mac's home that were asked for and are not there. Untrusted. */
  missing: string[];
}

export const RUN_MISSING_MAX = 100;

/** A workspace's `reply` to the last `run-files` part. `bundle`: {@link runDigest} of what it took. */
export type RunFilesAnswer = { ok: false; error: string } | { ok: true; bundle: string };
/** A workspace's `reply` to `run-return`. `pending`: the record run's command is still going. */
export type RunReturnAnswer = { ok: false; error: string } | { ok: true; pending: true } | { ok: true; parts: number; data: string };
/** A workspace's `reply` to `run-record`. `commit`: the checkout's after the reset; null with no project. */
export type RunRecordAnswer = { ok: false; error: string } | { ok: true; commit: string | null; ran: boolean };

/**
 * The `harness` of the launch-env request the record run's environment comes
 * from. The host answers it once, for the run it sent `run-record` and that
 * run's machine only: the listed `projectKeys` and the connections'
 * placeholders, whose requests it records; no sign-in and no MCP server.
 */
export const RECORD_LAUNCH = 'record';

const COMMIT = /^([0-9a-f]{40}|[0-9a-f]{64})$/;

export function parseRunRecordAnswer(body: unknown): RunRecordAnswer | null {
  const a = body as { ok?: unknown; error?: unknown; commit?: unknown; ran?: unknown } | null;
  if (a?.ok === false) return typeof a.error === 'string' ? { ok: false, error: a.error.slice(0, 500) } : null;
  if (a?.ok !== true || typeof a.ran !== 'boolean') return null;
  if (a.commit !== null && (typeof a.commit !== 'string' || !COMMIT.test(a.commit))) return null;
  return { ok: true, commit: a.commit, ran: a.ran };
}

/** A bundle's name, as `prompt-run` gives it. */
export const runDigest = (text: string): string => sha256B64url(utf8(text));

export function runParts(value: RunBundle | RunReturn): string[] {
  const text = JSON.stringify(value);
  const parts: string[] = [];
  for (let at = 0; at < text.length; at += RUN_PART_CHARS) parts.push(text.slice(at, at + RUN_PART_CHARS));
  return parts;
}

const json = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
};

/** The parts put together. Null when it is not a bundle whose files are exactly what it says it uses. */
export function parseRunBundle(text: string): RunBundle | null {
  const b = json(text) as RunBundle | null;
  if (!b || b.v !== 2 || typeof b.run !== 'string' || !b.run || typeof b.home !== 'string' || !b.home.startsWith('/')) return null;
  const uses = parseRunUses(b.uses, b.home);
  return uses && !runFilesProblem(uses, b.files) ? { v: 2, run: b.run, home: b.home, uses, files: b.files } : null;
}

const commandOf = (raw: unknown): RunCommandRecord | null | undefined => {
  if (raw === null) return null;
  const c = raw as RunCommandRecord | undefined;
  if (!c || typeof c.quiet !== 'boolean' || typeof c.counted !== 'boolean' || !Array.isArray(c.attempts) || c.attempts.length > 4) return undefined;
  if (!c.attempts.every((a) => a && typeof a.status === 'string' && typeof a.output === 'string')) return undefined;
  return { attempts: c.attempts.map(({ status, output }) => ({ status, output })), quiet: c.quiet, counted: c.counted };
};

/**
 * What the machine says, checked against what this run was sent: it is the
 * run's own word, so anything but the listed state, as data, refuses it all.
 */
export function parseRunReturn(text: string, sent: Pick<RunBundle, 'run' | 'uses'>): RunReturn | null {
  const r = json(text) as RunReturn | null;
  if (!r || r.v !== 2 || r.run !== sent.run) return null;
  const command = commandOf(r.command);
  if (command === undefined) return null;
  if (r.state !== null && runFilesProblem({ source: [], instructions: [], state: sent.uses.state }, r.state)) return null;
  if (!Array.isArray(r.missing) || r.missing.length > RUN_MISSING_MAX) return null;
  if (!r.missing.every((p) => typeof p === 'string' && p.length <= 1024)) return null;
  return { v: 2, run: r.run, state: r.state, command, missing: r.missing };
}

/** The record run's return: the command's record, and no state, which is thrown away. */
export function parseRecordReturn(text: string, sent: Pick<RunBundle, 'run' | 'uses'>): RunReturn | null {
  const r = parseRunReturn(text, sent);
  return r && r.state === null && r.command !== null ? r : null;
}
