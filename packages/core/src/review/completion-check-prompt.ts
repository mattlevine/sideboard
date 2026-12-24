/**
 * The completion check's words: what it judges against (the brief's Done-when),
 * the checker's instructions, reading its verdict, and the turn that carries
 * misses back. Both prompts are budgeted (agents/prompt-budget.ts).
 */

/** Turns a PR's misses may go back to its worker. The next miss stops at `limit`. */
export const COMPLETION_SEND_BACK_LIMIT = 2;

/** First words of a send-back turn. */
export const SEND_BACK_LEAD = 'Completion check:';

const DIFF_MAX_CHARS = 60_000;
const BRIEF_MAX_CHARS = 8_000;
const MAX_MISSES = 8;
const MISS_MAX_CHARS = 400;

export type CompletionCriteria = { source: 'done-when' | 'goal'; text: string };

export type CompletionVerdict = { met: boolean; misses: string[]; unchecked?: string[] };

const HEADING_RE = /^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
/** `Name:` or `Name (a note):`. Group 1 is the name, 2 what follows the colon. */
const LABEL_RE = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?([A-Za-z][A-Za-z -]{0,30}?)(?:\*\*|__)?(?:\s*(?:\([^)]*\)|\[[^\]]*\]))?(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.*)$/;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s/;

const DONE_WHEN = String.raw`(?:done[- ]?when|definition of done|acceptance criteria)\b`;
/** A heading that is the words, alone or with a note set off: "(all visible in the diff)". */
const DONE_WHEN_HEADING_RE = new RegExp(String.raw`^${DONE_WHEN}(?:\s*[([,;—–-].*)?$`, 'i');
const DONE_WHEN_ANY_HEADING_RE = new RegExp(`^${DONE_WHEN}`, 'i');
/** Group 1 is any words between the name (and its bracketed note) and the colon, 2 what follows it. */
const DONE_WHEN_LABEL_RE = new RegExp(
  String.raw`^\s*(?:[-*+]\s+)?${DONE_WHEN}(?:\s*(?:\([^)]*\)|\[[^\]]*\]))?([^:]*):(.*)$`,
  'i',
);
/** A line that starts to say what done means, or a sentence on one that does. */
const DONE_WHEN_MENTION_RE = new RegExp(
  String.raw`(?:^[\s>#*_+-]*(?:\d+[.)]\s+)?[*_]*${DONE_WHEN}|[.;!?]\s+[*_]*${DONE_WHEN}(?:\s*\([^)]*\))?[*_]*\s*:)`,
  'im',
);

/** Why a check does not run: see {@link completionCriteria}. */
export const UNREADABLE_DONE_WHEN =
  'The brief’s criteria could not be read in full, so the PR was not checked. Write them as "Done when:" and one list.';

/**
 * Labels and headings that start something other than criteria. Any other one
 * with a list behind it may be a further group (`Phone:`), so it is not assumed.
 */
const NOT_CRITERIA_RE =
  /^(?:out of scope|not in scope|non[- ]?goals?|not doing|do(?: not|n't)|notes?|context|background|why|read|(?:how|where) to test|test(?:ing)?|constraints|(?:already )?decided)\b/i;

/** How one brief section is found: by its heading, or by its label (returning the text after it). */
type SectionName = { heading: RegExp; label: (line: string) => string | null; listedOnly?: boolean };

const GOAL: SectionName = {
  listedOnly: true, // a prose Goal is often followed by other lists; a listed one must be whole
  heading: /^goal(?:\s*[([].*)?$/i,
  label: (line) => {
    const m = LABEL_RE.exec(line);
    return m && /^goal$/i.test(m[1]!.trim()) ? m[2]! : null;
  },
};

/**
 * A Done-when. `loose` also takes other words before the colon ("Done when all of
 * these hold:") when nothing follows it, so a list or paragraph is what counts.
 */
function doneWhenName(loose: boolean): SectionName {
  return {
    heading: loose ? DONE_WHEN_ANY_HEADING_RE : DONE_WHEN_HEADING_RE,
    label: (line) => {
      // "**Done when** (x):" and "**Done when:**" read as if not bold.
      const m = DONE_WHEN_LABEL_RE.exec(line.replace(/(\*\*|__)(.*?)\1/, '$2'));
      if (!m) return null;
      return !m[1]!.trim() || (loose && !m[2]!.trim()) ? m[2]! : null;
    },
  };
}

const headingLevel = (line: string) => line.trimStart().indexOf(' ');

function headingName(line: string): string | null {
  const m = HEADING_RE.exec(line);
  return m ? m[1]!.replace(/[*_:]/g, '').trim() : null;
}

const indentOf = (line: string) => line.length - line.trimStart().length;

/**
 * Lines without blank ends or the indent they all share. Never trim the joined
 * text: that unindents the first bullet alone and nests its siblings under it.
 */
function dedent(lines: string[]): string | null {
  const used = lines.filter((l) => l.trim());
  if (used.length === 0) return null;
  const shared = Math.min(...used.map(indentOf));
  return lines.map((l) => l.slice(shared)).join('\n').replace(/^(?:\s*\n)+/, '').trimEnd();
}

/**
 * Whether ending a section at `from` leaves part of it behind: list items, or,
 * where labels group it, another labelled line. Stops at what clearly starts
 * something else (`NOT_CRITERIA_RE`, or a heading no deeper than `level`: the
 * section's own, or `##` for a label).
 */
function leavesCriteria(lines: string[], from: number, level: number, grouped: boolean): boolean {
  for (const line of lines.slice(from)) {
    const heading = headingName(line);
    if (heading !== null) {
      if (headingLevel(line) <= level || NOT_CRITERIA_RE.test(heading)) return false;
      continue;
    }
    const label = LABEL_RE.exec(line);
    if (label && NOT_CRITERIA_RE.test(label[1]!.trim())) return false;
    if (LIST_ITEM_RE.test(line) || (label && grouped)) return true;
  }
  return false;
}

/**
 * A section's lines from `from`. It ends at a heading, at another `Name:` label,
 * or at a blank line followed by text that is neither listed nor nested under a
 * bullet. Under a heading (`level` is its depth), a label on the first line and
 * further paragraphs of prose are still the section's own. Empty when that end
 * would leave part of the criteria out: a partial list is never graded.
 */
function sectionBody(lines: string[], from: number, first: string, level: number, listedOnly: boolean): string | null {
  const out = first ? [first] : [];
  let bullet = Infinity; // the shallowest bullet's indent; deeper text is nested under one
  let j = from;
  for (; j < lines.length; j++) {
    const line = lines[j]!;
    if (headingName(line) !== null) break;
    if (!line.trim()) {
      const next = lines.slice(j + 1).find((l) => l.trim());
      const more = next !== undefined && (LIST_ITEM_RE.test(next) || indentOf(next) > bullet);
      if (!more && out.length > 0 && (!level || bullet !== Infinity)) break;
      continue;
    }
    if (LIST_ITEM_RE.test(line)) bullet = Math.min(bullet, indentOf(line));
    else if (LABEL_RE.test(line) && indentOf(line) <= bullet && (!level || out.length > 0)) break;
    out.push(line);
  }
  const grouped = out.length > 0 && !LIST_ITEM_RE.test(out[0]!) && LABEL_RE.test(out[0]!);
  if ((!listedOnly || grouped || bullet !== Infinity) && leavesCriteria(lines, j, level || 2, grouped)) return '';
  return dedent(out);
}

/** A `## Name` section, or a `Name:` paragraph (with any list under it). */
function briefSection(brief: string, name: SectionName): string | null {
  const lines = brief.split('\n');
  const listedOnly = Boolean(name.listedOnly);
  for (let i = 0; i < lines.length; i++) {
    const heading = headingName(lines[i]!);
    if (heading !== null) {
      if (name.heading.test(heading)) return sectionBody(lines, i + 1, '', headingLevel(lines[i]!), listedOnly);
      continue;
    }
    const rest = name.label(lines[i]!);
    if (rest !== null) return sectionBody(lines, i + 1, rest.trim(), 0, listedOnly);
  }
  return null;
}

/**
 * What the check judges against: the brief's Done-when, else its Goal, else the
 * whole brief. Null when the brief has a Done-when this cannot read: grading the
 * Goal instead would ask for things the Done-when may rule out.
 */
export function completionCriteria(brief: string): CompletionCriteria | null {
  const doneWhen = briefSection(brief, doneWhenName(false)) ?? briefSection(brief, doneWhenName(true));
  if (doneWhen) return { source: 'done-when', text: doneWhen };
  if (DONE_WHEN_MENTION_RE.test(brief)) return null;
  const goal = briefSection(brief, GOAL);
  return goal === '' ? null : { source: 'goal', text: goal ?? dedent(brief.split('\n')) ?? '' };
}

function clip(text: string, max: number): { text: string; clipped: boolean } {
  return text.length > max
    ? { text: `${text.slice(0, max)}\n…(truncated)`, clipped: true }
    : { text, clipped: false };
}

/**
 * The criteria as the items the checker judges one by one: each top-level list
 * item (with what is indented under it), else the whole text. `intro` is any
 * text ahead of the list.
 */
export function criteriaItems(text: string): { intro: string; items: string[] } {
  const lines = text.split('\n');
  const indents = lines.filter((l) => LIST_ITEM_RE.test(l)).map((l) => l.length - l.trimStart().length);
  if (indents.length === 0) return { intro: '', items: [text.trim()].filter(Boolean) };
  const top = Math.min(...indents);
  const intro: string[] = [];
  const items: string[] = [];
  for (const line of lines) {
    if (LIST_ITEM_RE.test(line) && line.length - line.trimStart().length === top) {
      items.push(line.replace(LIST_ITEM_RE, '').trim());
    } else if (items.length === 0) intro.push(line);
    else if (line.trim()) items[items.length - 1] += `\n${line.trimEnd()}`;
  }
  return { intro: intro.join('\n').trim(), items };
}

/** The checker's instructions, then the inputs. */
export function completionCheckPrompt(input: {
  brief: string;
  criteria: CompletionCriteria;
  diff: string;
  /** Absolute capture paths per pair, newest first. */
  captures: { label: string; before: string | null; after: string | null }[];
}): string {
  const section = input.criteria.source === 'done-when' ? 'DONE WHEN' : 'GOAL';
  const diff = clip(input.diff.trim() || '(empty)', DIFF_MAX_CHARS);
  const { intro, items } = criteriaItems(input.criteria.text);
  const parts = [
    `Check one pull request against what its task says done means: the ${section} items below, and no other requirement. Use only these inputs, and open the capture images listed.`,
    'A miss is an item the diff or captures show is unmet, as one sentence the author can act on. What they cannot show (PR description, CI, running the app) goes in unchecked, never misses. Edge cases and style are not items.',
    'Reply with only JSON: {"met": true or false, "misses": [{"item": 1, "miss": "..."}], "unchecked": [{"item": 2, "why": "..."}]}',
    '',
    `${section}:`,
    ...(intro ? [intro] : []),
    ...(items.length > 1 ? items.map((item, i) => `${i + 1}. ${item}`) : items), // one item is item 1
  ];
  if (input.criteria.source === 'done-when') {
    parts.push('', 'BRIEF (context, not requirements):', clip(input.brief, BRIEF_MAX_CHARS).text);
  }
  parts.push('', 'CAPTURES (before/after images of the app window):');
  if (input.captures.length === 0) parts.push('none');
  for (const c of input.captures) {
    parts.push(`- ${c.label}: before ${c.before ?? 'not captured'}; after ${c.after ?? 'not captured'}`);
  }
  parts.push(
    '',
    diff.clipped
      ? 'DIFF (truncated: an item whose change may be in the cut part is unchecked, not a miss):'
      : 'DIFF:',
    diff.text,
  );
  return parts.join('\n');
}

const oneSentence = (text: string, max = MISS_MAX_CHARS) => {
  const line = text.trim().replace(/\s+/g, ' ');
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
};

/**
 * One entry of `misses` or `unchecked`, with the item it names. When the items
 * are given, the entry must name one of them, so a requirement of the checker's
 * own (a plain string too) is dropped.
 */
function entry(raw: unknown, field: 'miss' | 'why', items?: string[]): { text: string; item: string | null } | null {
  if (typeof raw === 'string') return !items && raw.trim() ? { text: raw, item: null } : null;
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Record<string, unknown>;
  const text = typeof row[field] === 'string' ? (row[field] as string) : '';
  const item = items?.[Number(row.item) - 1] ?? null;
  if ((items && item === null) || (!text.trim() && field === 'miss')) return null;
  return { text, item };
}

function entries(raw: unknown, field: 'miss' | 'why', items?: string[]) {
  return (Array.isArray(raw) ? raw : [])
    .map((value) => entry(value, field, items))
    .filter((value): value is NonNullable<typeof value> => value !== null);
}

function normalizeVerdict(raw: unknown, items?: string[]): CompletionVerdict | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as { met?: unknown; misses?: unknown; unchecked?: unknown };
  if (typeof row.met !== 'boolean') return null;
  // "The item (why it was not checked)", so the person can read what was skipped.
  const skippedEntries = entries(row.unchecked, 'why', items);
  const unchecked = skippedEntries
    .slice(0, MAX_MISSES)
    .map(({ text, item }) => {
      if (!item) return oneSentence(text);
      const why = oneSentence(text, 160);
      return `${oneSentence(item, 220)}${why ? ` (${why})` : ''}`;
    })
    .filter(Boolean);
  const skipped = unchecked.length > 0 ? { unchecked } : {};
  if (row.met) return { met: true, misses: [], ...skipped };
  // An item named in both is one the inputs cannot settle: unverifiable wins over a miss.
  const cannotShow = new Set(skippedEntries.map((e) => e.item).filter(Boolean));
  const misses = entries(row.misses, 'miss', items)
    .filter(({ item }) => !item || !cannotShow.has(item))
    .slice(0, MAX_MISSES)
    .map(({ text }) => oneSentence(text));
  if (misses.length > 0) return { met: false, misses, ...skipped };
  // Nothing shown to be missing: what could not be checked is not a miss.
  // A "not met" with neither has nothing specific to send back.
  return unchecked.length > 0 ? { met: true, misses: [], unchecked } : null;
}

/** The last `{"met": …}` object in the checker's reply, or null when there is none. */
export function parseCompletionVerdict(text: string, items?: string[]): CompletionVerdict | null {
  const starts = [...text.matchAll(/\{\s*"(?:met|misses|unchecked)"\s*:/g)].map((m) => m.index!);
  for (const start of starts.reverse()) {
    for (let end = text.indexOf('}', start); end !== -1; end = text.indexOf('}', end + 1)) {
      try {
        const verdict = normalizeVerdict(JSON.parse(text.slice(start, end + 1)), items);
        if (verdict) return verdict;
        break;
      } catch {
        // not a whole object yet: extend to the next `}`
      }
    }
  }
  return null;
}

/** The turn that carries misses back to the worker. */
export function sendBackPrompt(misses: string[], sendBack: number | 'person'): string {
  const why = sendBack === 'person' ? 'the person sent it back' : `send-back ${sendBack} of ${COMPLETION_SEND_BACK_LIMIT}`;
  return [
    `${SEND_BACK_LEAD} this PR does not yet meet the Done-when in .context/brief.md (${why}).`,
    ...misses.map((m) => `- ${m}`),
    'Fix these and push. Sideboard checks again when this turn ends.',
  ].join('\n');
}
