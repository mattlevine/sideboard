/**
 * Whether a database query is one statement, read as Postgres reads it, and how
 * the cloud host sends it so it cannot write
 * (docs/system/cloud-automations-prompts.md). The host asks before it sends; a
 * Mac can ask before it shows the query for approval. Text only, so anything can
 * import it.
 */

const SPACE = ' \t\n\r\f\v';
const NEWLINE = '\n\r';
/** Postgres takes every byte past ASCII as part of a name. */
const WORD_START = /[A-Za-z_\u0080-\uffff]/;
const WORD = /[A-Za-z_0-9$\u0080-\uffff]*/y;
const DIGITS = /[0-9]+/y;
const DOLLAR_TAG = /\$([A-Za-z_\u0080-\uffff][A-Za-z_0-9\u0080-\uffff]*)?\$/y;

const stick = (re: RegExp, text: string, at: number): string | null => {
  re.lastIndex = at;
  return re.exec(text)?.[0] ?? null;
};

/** Past a `--` comment, at its line's end. */
function pastLine(sql: string, at: number): number {
  while (at < sql.length && !NEWLINE.includes(sql[at]!)) at++;
  return at;
}

/** Past a block comment, which nests; -1 when it never closes. */
function pastBlock(sql: string, at: number): number {
  let depth = 0;
  while (at < sql.length) {
    if (sql.startsWith('/*', at)) (depth++, (at += 2));
    else if (sql.startsWith('*/', at)) {
      at += 2;
      if (--depth === 0) return at;
    } else at++;
  }
  return -1;
}

/** Where a string that goes on over a line break starts again; null when it ended. */
function goesOn(sql: string, at: number): number | null {
  let broke = false;
  while (at < sql.length) {
    if (SPACE.includes(sql[at]!)) {
      if (NEWLINE.includes(sql[at]!)) broke = true;
      at++;
    } else if (sql.startsWith('--', at)) at = pastLine(sql, at);
    else break;
  }
  return broke && sql[at] === "'" ? at + 1 : null;
}

/** Past a string that opens at `at`; `escapes` for `E'…'`. -1 when it never closes. */
function pastString(sql: string, at: number, escapes: boolean): number {
  at++;
  while (at < sql.length) {
    if (escapes && sql[at] === '\\') at += 2;
    else if (sql[at] !== "'") at++;
    else if (sql[at + 1] === "'") at += 2;
    else {
      const more = goesOn(sql, at + 1);
      if (more === null) return at + 1;
      at = more;
    }
  }
  return -1;
}

const past = (sql: string, close: string, from: number): number => {
  const at = sql.indexOf(close, from);
  return at < 0 ? -1 : at + close.length;
};

/**
 * How a query may begin. A read-only transaction still lets `copy … to program`,
 * `prepare` and `commit` through, so what is not a read by its first word is
 * not sent.
 */
const READS = new Set(['select', 'with', 'values', 'table', 'show', 'explain']);

/** Why the cloud will not send this query, in words for the person; null when it will. */
export function cloudQueryProblem(sql: string): string | null {
  let at = 0;
  let started = false;
  let ended = false;
  while (at < sql.length) {
    const c = sql[at]!;
    if (SPACE.includes(c)) at++;
    else if (sql.startsWith('--', at)) at = pastLine(sql, at);
    else if (sql.startsWith('/*', at)) at = pastBlock(sql, at);
    else if (c === ';') (at++, (ended = started));
    else {
      if (ended) return 'it holds more than one statement';
      if (!started && c !== '(' && !READS.has((stick(WORD, sql, at) ?? '').toLowerCase())) return 'it does not begin with select, with, values, table, show or explain';
      started = true;
      const tag = c === '$' ? stick(DOLLAR_TAG, sql, at) : null;
      if (c === "'") at = pastString(sql, at, false);
      else if (c === '"') at = past(sql, '"', at + 1);
      else if (tag) at = past(sql, tag, at + tag.length);
      else if (WORD_START.test(c)) {
        const word = stick(WORD, sql, at)!;
        at += word.length;
        if ((word === 'e' || word === 'E') && sql[at] === "'") at = pastString(sql, at, true);
      } else at += stick(DIGITS, sql, at)?.length ?? 1;
    }
    if (at < 0) return 'a quote or a comment in it is never closed';
  }
  return started ? null : 'it is empty';
}

/**
 * Fails the whole request unless the transaction is read-only and strings are
 * read the way `cloudQueryProblem` reads them. It returns no row, and once it
 * has run the transaction cannot be made writable again.
 */
const GUARD = "select 1 where (1 / (current_setting('transaction_read_only') = 'on' and current_setting('standard_conforming_strings') = 'on')::int) = 0;";

/**
 * The approved query, sent with two statements ahead of it in the one
 * transaction Postgres gives a request. Only for a query `cloudQueryProblem`
 * passes.
 */
export const readOnlyQuery = (sql: string): string => ['set transaction read only;', GUARD, sql].join('\n');
