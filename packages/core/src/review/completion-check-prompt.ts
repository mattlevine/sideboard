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

export type CompletionVerdict = { met: boolean; misses: string[] };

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
  const parts = [
    `Check one pull request against what its task says done means: ${section} below. Use only these inputs, and open the capture images listed.`,
    `A miss is a requirement in ${section} that the change does not meet. Write each miss as one specific sentence the author can act on. Do not report style, or anything ${section} does not ask.`,
    'Reply with only JSON: {"met": true or false, "misses": ["..."]}',
    '',
    `${section}:`,
    input.criteria.text,
  ];
  if (input.criteria.source === 'done-when') {
    parts.push('', 'BRIEF:', clip(input.brief, BRIEF_MAX_CHARS).text);
  }
  parts.push('', 'CAPTURES (before/after images of the app window):');
  if (input.captures.length === 0) parts.push('none');
  for (const c of input.captures) {
    parts.push(`- ${c.label}: before ${c.before ?? 'not captured'}; after ${c.after ?? 'not captured'}`);
  }
  parts.push(
    '',
    diff.clipped
      ? 'DIFF (truncated: a requirement whose change may be in the cut part is not a miss):'
      : 'DIFF:',
    diff.text,
  );
  return parts.join('\n');
}

function normalizeVerdict(raw: unknown): CompletionVerdict | null {
  if (!raw || typeof raw !== 'object') return null;
  const { met, misses } = raw as { met?: unknown; misses?: unknown };
  if (typeof met !== 'boolean') return null;
  if (met) return { met: true, misses: [] };
  const list = (Array.isArray(misses) ? misses : [])
    .filter((m): m is string => typeof m === 'string')
    .map((m) => m.trim().replace(/\s+/g, ' '))
    .filter(Boolean)
    .slice(0, MAX_MISSES)
    .map((m) => (m.length > MISS_MAX_CHARS ? `${m.slice(0, MISS_MAX_CHARS - 1)}…` : m));
  // A "not met" with nothing specific cannot go back to the worker.
  return list.length > 0 ? { met: false, misses: list } : null;
}

/** The last `{"met": …}` object in the checker's reply, or null when there is none. */
export function parseCompletionVerdict(text: string): CompletionVerdict | null {
  const starts = [...text.matchAll(/\{\s*"(?:met|misses)"\s*:/g)].map((m) => m.index!);
  for (const start of starts.reverse()) {
    for (let end = text.indexOf('}', start); end !== -1; end = text.indexOf('}', end + 1)) {
      try {
        const verdict = normalizeVerdict(JSON.parse(text.slice(start, end + 1)));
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
export function sendBackPrompt(misses: string[], sendBack: number): string {
  return [
    `${SEND_BACK_LEAD} this PR does not yet meet the Done-when in .context/brief.md (send-back ${sendBack} of ${COMPLETION_SEND_BACK_LIMIT}).`,
    ...misses.map((m) => `- ${m}`),
    'Fix these and push. Sideboard checks again when this turn ends.',
  ].join('\n');
}
