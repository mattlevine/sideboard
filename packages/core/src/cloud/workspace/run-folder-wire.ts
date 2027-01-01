/**
 * What a prompt run's workspace is given before its turn and gives back after
 * it (docs/system/cloud-automations-prompts.md). Both go over the control
 * channel in parts: a `prompt-run` frame has no room for files. The host sends
 * the bundle as `run-files`, names it in `prompt-run`, and asks for the return
 * as `run-return`, before the machine stops.
 */
import { parseRunUses, runFilesProblem } from '../automation/run-uses-spec.js';
import type { RunUses } from '../automation/run-uses.js';
import type { AutomationFile, AutomationRunResult } from '../automation/types.js';
import { sha256B64url, utf8 } from '../encoding.js';
import { RUN_POST_MAX_CHARS } from './prompt-run-wire.js';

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
  /** Why the state of a run that counted was not collected, in the machine's words. */
  problem?: string;
  /** What the run posted to its chat. Untrusted. */
  posted?: string;
  /** The turn's last words, where they are something to tell. Untrusted. */
  reply?: string;
}

export const RUN_MISSING_MAX = 100;

/** A workspace's `reply` to the last `run-files` part. `bundle`: {@link runDigest} of what it took. */
export type RunFilesAnswer = { ok: false; error: string } | { ok: true; bundle: string };
/** A workspace's `reply` to `run-return`. */
export type RunReturnAnswer = { ok: false; error: string } | { ok: true; parts: number; data: string };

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
  const words = (value: unknown, max: number) => (typeof value === 'string' && value ? value.slice(0, max) : undefined);
  const problem = words(r.problem, 300);
  const posted = words(r.posted, RUN_POST_MAX_CHARS);
  const reply = words(r.reply, RUN_POST_MAX_CHARS);
  return { v: 2, run: r.run, state: r.state, command, missing: r.missing, ...(problem ? { problem } : {}), ...(posted ? { posted } : {}), ...(reply ? { reply } : {}) };
}
