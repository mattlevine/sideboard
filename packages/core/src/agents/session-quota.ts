import type { AgentKind } from '../types/thread.js';

/**
 * Provider session/usage quota (Claude “session limit”, weekly/opus caps, etc.).
 * Not context-window overflow and not billing/credits.
 */
export function isSessionQuotaLimit(text: string): boolean {
  const lower = text.trim().toLowerCase();
  if (!lower) return false;
  if (/credit balance is too low|out of credits|insufficient.?quota|billing/.test(lower)) {
    return false;
  }
  if (/prompt is too long|context.*(too long|exceed)|conversation too long/.test(lower)) {
    return false;
  }
  return (
    /you've hit your/.test(lower) ||
    /hit your (session|weekly|opus) limit/.test(lower) ||
    /usage limit/.test(lower) ||
    (/rate.?limit|too many requests|\b429\b/.test(lower) && /reset/i.test(text))
  );
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH = `(${MONTHS.join('|')})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?`;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Claude: “resets 7:10pm (America/Los_Angeles)”, “resets 7pm”. */
const RESETS_CLOCK = /resets\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)(?:\s*\(([^)]+)\))?/i;

/** A longer window with a date: “resets Jan 3, 5pm”, “resets Jan 3 at 5:00pm (Europe/London)”. */
const RESETS_DATE = new RegExp(
  `resets\\s+(?:on\\s+)?${MONTH}(?:,?\\s+(\\d{4}))?(?:,\\s*|\\s+at\\s+|\\s+)` +
    `(\\d{1,2})(?::(\\d{2}))?\\s*(am|pm)(?:\\s*\\(([^)]+)\\))?`,
  'i',
);

/**
 * Codex, in this computer's time zone: “try again at 8:58 AM” when the window
 * ends today, else “try again at Jan 3rd, 2027 8:58 AM” (codex-rs
 * `format_retry_timestamp`).
 */
const TRY_AGAIN_AT = new RegExp(
  `try again at\\s+(?:${MONTH},?\\s+(\\d{4}),?\\s+)?(\\d{1,2}):(\\d{2})\\s*(am|pm)`,
  'i',
);

function hour24(hour12: string, ampm: string): number {
  return (Number(hour12) % 12) + (ampm.toLowerCase() === 'pm' ? 12 : 0);
}

/** For a time named to the minute that is today and not over yet: never “now”. */
function stillAhead(at: Date, now: Date): Date {
  return at.getTime() > now.getTime() ? at : new Date(now.getTime() + 60_000);
}

/** Best-effort parse of when a limit resets; null when the message does not say. */
export function parseSessionQuotaResetAt(
  text: string,
  now: Date = new Date(),
): Date | null {
  const clock = text.match(RESETS_CLOCK);
  if (clock) {
    const hour = hour24(clock[1]!, clock[3]!);
    const minute = Number(clock[2] ?? 0);
    const timeZone = clock[4]?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
    const at = zonedWallTimeToUtc(now, hour, minute, timeZone);
    if (!at) return null;
    // Use tomorrow only once that clock time's minute is over today (in-zone).
    if (at.getTime() + 60_000 <= now.getTime()) {
      return zonedWallTimeToUtc(new Date(now.getTime() + DAY_MS), hour, minute, timeZone);
    }
    return stillAhead(at, now);
  }

  const dated = text.match(RESETS_DATE);
  if (dated) {
    const [, month, day, year, hour12, minute, ampm, zone] = dated;
    const timeZone = zone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
    const on = (y: number) =>
      zonedDateToUtc(
        { year: y, month: MONTHS.indexOf(month!.toLowerCase()) + 1, date: Number(day) },
        hour24(hour12!, ampm!),
        Number(minute ?? 0),
        timeZone,
      );
    if (year) return on(Number(year));
    const at = on(now.getFullYear());
    // No year and already well past: the window ends next year.
    return at && at.getTime() < now.getTime() - DAY_MS ? on(now.getFullYear() + 1) : at;
  }

  const relative = text.match(
    /resets\s+in\s+(\d+)\s*(minutes?|hours?|days?)/i,
  );
  if (relative) {
    const n = Number(relative[1]);
    const unit = relative[2]!.toLowerCase();
    const ms =
      unit.startsWith('day')
        ? n * DAY_MS
        : unit.startsWith('hour')
          ? n * 60 * 60 * 1000
          : n * 60 * 1000;
    return new Date(now.getTime() + ms);
  }

  const retry = text.match(TRY_AGAIN_AT);
  if (retry) {
    const [, month, day, year, hour12, minute, ampm] = retry;
    const hour = hour24(hour12!, ampm!);
    if (month) {
      return new Date(
        Number(year),
        MONTHS.indexOf(month.toLowerCase()),
        Number(day),
        hour,
        Number(minute),
      );
    }
    const at = new Date(now);
    at.setHours(hour, Number(minute), 0, 0);
    // Codex drops the seconds, so the minute it names can already have started.
    // A bare time is always today: never read it as tomorrow.
    return stillAhead(at, now);
  }

  return null;
}

/**
 * A provider's own limit line. Anchored to the start of the line, so a failed
 * turn whose text only quotes such a message is not read as a limit.
 */
const LIMIT_NOTICE =
  /^(?:(?:exit \d+|error|[\w ]+ (?:run|startup) failed):\s*)*(?:you(?:['’]ve| have)? hit your (?:[\w-]+ ){0,2}limit\b|claude(?: ai)? usage limit reached\b)/i;

/** The last usage-limit line in a failed turn's error output, or null. */
export function sessionLimitNotice(text: string): string | null {
  for (const line of text.split('\n').reverse()) {
    const trimmed = line.trim();
    if (trimmed.length <= 600 && LIMIT_NOTICE.test(trimmed) && isSessionQuotaLimit(trimmed)) {
      return trimmed;
    }
  }
  return null;
}

/**
 * Convert a wall-clock hour:minute on the calendar day of `day` in `timeZone` to UTC.
 * Uses Intl offset probing (no extra deps).
 */
function zonedWallTimeToUtc(
  day: Date,
  hour: number,
  minute: number,
  timeZone: string,
): Date | null {
  try {
    const cal = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    const parts = Object.fromEntries(
      cal
        .formatToParts(day)
        .filter((p) => p.type !== 'literal')
        .map((p) => [p.type, p.value]),
    ) as { year: string; month: string; day: string };
    return zonedDateToUtc(
      { year: Number(parts.year), month: Number(parts.month), date: Number(parts.day) },
      hour,
      minute,
      timeZone,
    );
  } catch {
    return null;
  }
}

/** Same, for a calendar date already known in `timeZone` (`month` is 1–12). */
function zonedDateToUtc(
  { year, month, date }: { year: number; month: number; date: number },
  hour: number,
  minute: number,
  timeZone: string,
): Date | null {
  if (![year, month, date].every((n) => Number.isFinite(n))) return null;
  try {
    const utcGuess = Date.UTC(year, month - 1, date, hour, minute, 0);
    const dtf = new Intl.DateTimeFormat('en-US', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
    const offsetAt = (instant: number) => {
      const asParts = Object.fromEntries(
        dtf
          .formatToParts(new Date(instant))
          .filter((p) => p.type !== 'literal')
          .map((p) => [p.type, p.value]),
      ) as Record<string, string>;
      const asUtc = Date.UTC(
        Number(asParts.year),
        Number(asParts.month) - 1,
        Number(asParts.day),
        Number(asParts.hour),
        Number(asParts.minute),
        Number(asParts.second || '0'),
      );
      return asUtc - instant;
    };
    // Probe twice: on a daylight-saving day the offset at the wall time read
    // as UTC is not the offset at the instant it names.
    return new Date(utcGuess - offsetAt(utcGuess - offsetAt(utcGuess)));
  } catch {
    return null;
  }
}

const FALLBACK_ORDER: AgentKind[] = [
  'cursor',
  'codex',
  'opencode',
  'claude',
];

/** Pick a different orchestrator-capable agent for quota failover. */
export function resolveQuotaFallbackAgent(
  current: AgentKind,
  preferred?: AgentKind | null,
): AgentKind {
  const ordered = [
    ...(preferred && preferred !== 'brightsy' ? [preferred] : []),
    ...FALLBACK_ORDER.filter((a) => a !== preferred),
  ];
  return (
    ordered.find((a) => a !== current) ??
    (current === 'cursor' ? 'codex' : 'cursor')
  );
}
