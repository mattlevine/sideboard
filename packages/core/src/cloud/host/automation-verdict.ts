import type { AutomationGrant, AutomationQuery } from '../automation/types.js';

/**
 * What the host's automation rules answer about one request (docs/system/
 * cloud-automations-keys.md). A request that goes on is rebuilt from the
 * values the rule checked: nothing else the sandbox wrote travels with it.
 */

export type VendorRequest = { method: string; path: string; query: URLSearchParams; body: Buffer };

/** The request as the host sends it: the path and query are written here, never copied. */
export type Upstream = { method: 'GET' | 'POST'; path: string; query: string; body?: string };

export type Verdict =
  | { ok: false; reason: string }
  /** Answered by the host itself: no vendor request, no key. */
  | { ok: true; answer: unknown }
  | {
      ok: true;
      send: Upstream;
      /** What a version's test records and a live run is held to. Absent for a lookup that carries no query. */
      query?: AutomationQuery;
      /** Only these parts of a 2xx JSON answer reach the sandbox; null refuses the whole answer. */
      cut?: (answer: unknown) => unknown | null;
    };

/** A command automation's grant, or what a prompt run was approved to use: the rules read its limits only. */
export type RuleContext = { grant: Pick<AutomationGrant, 'limits'>; now: number };

export const refuse = (reason: string): Verdict => ({ ok: false, reason });

export const isObject = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** The first key not allowed, or null. */
export const extraKey = (value: Record<string, unknown>, allowed: readonly string[]): string | null => Object.keys(value).find((k) => !allowed.includes(k)) ?? null;

/** A query string with only these parameters, each at most once; otherwise why not. */
export function params(query: URLSearchParams, allowed: readonly string[]): { values: Map<string, string> } | { reason: string } {
  const values = new Map<string, string>();
  for (const [key, value] of query) {
    if (!allowed.includes(key)) return { reason: `the parameter ${key.slice(0, 40)} is not allowed here` };
    if (values.has(key)) return { reason: `the parameter ${key} is given twice` };
    values.set(key, value);
  }
  return { values };
}

export function jsonBody(body: Buffer): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as unknown;
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/** A date and time with its zone: without one, two machines read two different windows. */
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;
/** How far ahead of the host's clock a window may end. */
const CLOCK_SKEW_MS = 5 * 60_000;

/**
 * Why a time window may not go on: not two times with zones, backwards, wider
 * than the approval's ceiling, or ending ahead of now. `slackMs` is for a
 * client that rounds both ends out to its bucket size.
 */
export function windowRefusal(start: unknown, end: unknown, maxMinutes: number, now: number, slackMs = 0): string | null {
  if (typeof start !== 'string' || typeof end !== 'string' || !ISO.test(start) || !ISO.test(end)) return 'the time window needs a start and an end, each with a time zone';
  const from = Date.parse(start);
  const to = Date.parse(end);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 'the time window is not two times';
  if (to <= from) return 'the time window ends before it starts';
  if (!Number.isFinite(maxMinutes) || maxMinutes <= 0) return 'no time window is approved';
  if (to - from > maxMinutes * 60_000 + slackMs) return `the time window is wider than the ${maxMinutes} minutes approved`;
  if (to > now + CLOCK_SKEW_MS + slackMs) return 'the time window ends in the future';
  return null;
}
