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
const LABEL_RE = /^\s*(?:[-*+]\s+)?(?:\*\*|__)?([A-Za-z][A-Za-z -]{0,30}?)(?:\*\*|__)?\s*:(?:\*\*|__)?\s*(.*)$/;
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s/;
const DONE_WHEN_RE = /^(?:done[- ]?when|definition of done|acceptance criteria)$/i;
const GOAL_RE = /^goal$/i;

function headingName(line: string): string | null {
  const m = HEADING_RE.exec(line);
  return m ? m[1]!.replace(/[*_:]/g, '').trim() : null;
}

/** A `## Name` section, or a `Name:` paragraph (with any list under it). */
function briefSection(brief: string, name: RegExp): string | null {
  const lines = brief.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const heading = headingName(lines[i]!);
    if (heading !== null) {
      if (!name.test(heading)) continue;
      const out: string[] = [];
      for (let j = i + 1; j < lines.length && headingName(lines[j]!) === null; j++) out.push(lines[j]!);
      return out.join('\n').trim() || null;
    }
    const label = LABEL_RE.exec(lines[i]!);
    if (!label || !name.test(label[1]!.trim())) continue;
    const out = label[2]!.trim() ? [label[2]!] : [];
    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j]!;
      if (headingName(line) !== null) break;
      if (!line.trim()) {
        const next = lines.slice(j + 1).find((l) => l.trim());
        if (out.length > 0 && !(next && LIST_ITEM_RE.test(next))) break;
        continue;
      }
      if (!LIST_ITEM_RE.test(line) && LABEL_RE.test(line)) break;
      out.push(line);
    }
    return out.join('\n').trim() || null;
  }
  return null;
}

/** What the check judges against: the brief's Done-when, else its Goal, else the whole brief. */
export function completionCriteria(brief: string): CompletionCriteria {
  const doneWhen = briefSection(brief, DONE_WHEN_RE);
  if (doneWhen) return { source: 'done-when', text: doneWhen };
  return { source: 'goal', text: briefSection(brief, GOAL_RE) ?? brief.trim() };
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
 * One entry of `misses` or `unchecked`, with the item it names. A plain string is
 * taken as it is. An object must name one of the items (when they are given), so
 * a requirement of the checker's own is dropped.
 */
function entry(raw: unknown, field: 'miss' | 'why', items?: string[]): { text: string; item: string | null } | null {
  if (typeof raw === 'string') return raw.trim() ? { text: raw, item: null } : null;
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
    .filter((value): value is NonNullable<typeof value> => value !== null)
    .slice(0, MAX_MISSES);
}

function normalizeVerdict(raw: unknown, items?: string[]): CompletionVerdict | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as { met?: unknown; misses?: unknown; unchecked?: unknown };
  if (typeof row.met !== 'boolean') return null;
  // "The item (why it was not checked)", so the person can read what was skipped.
  const unchecked = entries(row.unchecked, 'why', items)
    .map(({ text, item }) => {
      if (!item) return oneSentence(text);
      const why = oneSentence(text, 160);
      return `${oneSentence(item, 220)}${why ? ` (${why})` : ''}`;
    })
    .filter(Boolean);
  const skipped = unchecked.length > 0 ? { unchecked } : {};
  if (row.met) return { met: true, misses: [], ...skipped };
  const misses = entries(row.misses, 'miss', items).map(({ text }) => oneSentence(text));
  if (misses.length > 0) return { met: false, misses, ...skipped };
  // Nothing shown to be missing: what could not be checked is not a miss.
  // A "not met" with neither has nothing specific to send back.
  return unchecked.length > 0 ? { met: true, misses: [], unchecked } : null;
}

/** The last `{"met": …}` object in the checker's reply, or null when there is none. */
export function parseCompletionVerdict(text: string, items?: string[]): CompletionVerdict | null {
  const starts = [...text.matchAll(/\{\s*"(?:met|misses)"\s*:/g)].map((m) => m.index!);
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
