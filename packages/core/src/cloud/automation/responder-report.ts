/**
 * Builds the report. The model supplies a verdict and words; what was done comes only
 * from the records `ResponderTools` returned.
 */
import { z } from 'zod';
import type { ResponderActionRecord, ResponderReport } from './responder-types.js';

const reportSchema = z.object({
  verdict: z.enum(['got-in', 'attempted', 'benign', 'watch-failing', 'unsure']),
  summary: z.string().trim().min(1),
  recommendations: z.array(z.string()),
});

export type ModelReport = z.infer<typeof reportSchema>;

/** Keys beyond these three (an `actions` list, say) are dropped. */
export function parseModelReport(input: unknown): ModelReport | null {
  const parsed = reportSchema.safeParse(input);
  return parsed.success ? parsed.data : null;
}

/**
 * The model's words, and a tool's, can carry planted text onward into a phone card and a
 * chat. This leaves nothing a Markdown renderer would open or fetch: no brackets (so no
 * link, image or reference definition), no HTML, no character references or escapes that
 * would rebuild them, and no web address in a form that links itself. Running it twice
 * changes nothing. Text that is too long is shortened at a space and ends with `…`.
 */
export function plainText(text: string, max: number): string {
  const safe = text
    // Controls and invisible format characters, which could split a word the rules below look for.
    .replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, '')
    .replace(/\\/g, '/')
    .replace(/\[/g, '(')
    .replace(/\]/g, ')')
    .replace(/</g, '‹')
    .replace(/&(?=#|[a-z][a-z0-9]*;)/gi, '＆')
    .replace(/([`~])\1{2,}/g, '$1')
    .replace(/http(s?):/gi, 'hxxp$1:')
    .replace(/\/(?=\/)/g, '/ ')
    .replace(/(www)\./gi, '$1 .')
    .trim();
  if (safe.length <= max) return safe;
  const kept = safe.slice(0, max - 1);
  const space = /\s/.test(safe[max - 1]!) ? kept.length : Math.max(kept.lastIndexOf(' '), kept.lastIndexOf('\n'));
  return `${(space > 0 ? kept.slice(0, space) : kept).trimEnd()}…`;
}

/** A tool's record as it may be shown: its words are no safer than the model's. */
export function cleanRecord(record: ResponderActionRecord): ResponderActionRecord {
  return {
    ...record,
    action: plainText(record.action, 64),
    value: plainText(record.value, 512),
    reason: plainText(record.reason, 300),
    detail: record.detail === null ? null : plainText(record.detail, 500),
  };
}

/** The host's own account of the actions, put ahead of the model's words. */
export function actionLine(actions: ResponderActionRecord[]): string {
  const of = (state: ResponderActionRecord['state']) => actions.filter((a) => a.state === state);
  const named = (list: ResponderActionRecord[]) => list.map((a) => `${a.action} ${plainText(a.value, 80)}`).join(', ');
  const done = of('done');
  const asking = of('asking');
  const refused = of('refused').length;
  const failed = of('failed').length;
  return [
    done.length ? `Done: ${named(done)}.` : 'No action is confirmed done.',
    asking.length ? `Waiting for your approval: ${named(asking)}.` : '',
    refused ? `Refused: ${refused}.` : '',
    failed ? `Failed or unconfirmed: ${failed}.` : '',
  ]
    .filter(Boolean)
    .join(' ');
}

const RECOMMENDATIONS = 8;

/** `leftOut`: part of the output or of a lookup result was not read. */
export function buildReport(model: ModelReport, actions: ResponderActionRecord[], leftOut: boolean): ResponderReport {
  const acted = actions.some((a) => a.state === 'done' || a.state === 'asking');
  // "Nothing got through" is not believable over text nobody read in full, and "expected
  // activity" is not believable beside an action either.
  const doubtful =
    (leftOut && ['benign', 'attempted', 'watch-failing'].includes(model.verdict)) || (acted && model.verdict === 'benign');
  const recommendations = model.recommendations.map((r) => plainText(r, 300)).filter(Boolean);
  return {
    verdict: doubtful ? 'unsure' : model.verdict,
    summary: `${actionLine(actions)}\n\n${plainText(model.summary, 1_500)}`,
    recommendations: [
      ...(leftOut ? ['Part of the output or of a lookup was too long to be read. Look at the full alert.'] : []),
      ...recommendations.slice(0, RECOMMENDATIONS),
      ...(recommendations.length > RECOMMENDATIONS ? ['More recommendations were left out.'] : []),
    ],
    actions: [...actions],
  };
}
