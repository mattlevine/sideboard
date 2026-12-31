/**
 * Whether a query only reads, as far as its text can show. The Management
 * API's `read_only` leaves the transaction writable, and a run nobody watches
 * may send any listed query, so this takes only what it can tell: one `select`,
 * calling only functions known to read. A project's own function may do
 * anything, so a query that calls one is not listed.
 */
import { RUN_QUERY_CHARS } from '../run-uses.js';

const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

interface SqlToken {
  kind: 'word' | 'quoted' | 'value' | 'punct';
  text: string;
}

/** Postgres's own reading of comments and quotes; null when one is left open. */
function lex(sql: string): SqlToken[] | null {
  const out: SqlToken[] = [];
  const push = (kind: SqlToken['kind'], text: string) => out.push({ kind, text });
  for (let i = 0; i < sql.length; ) {
    const c = sql[i]!;
    if (/\s/.test(c)) i += 1;
    else if (c === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i += 1;
    } else if (c === '/' && sql[i + 1] === '*') {
      // Comments nest.
      let depth = 1;
      for (i += 2; i < sql.length && depth; ) {
        if (sql.startsWith('/*', i)) [depth, i] = [depth + 1, i + 2];
        else if (sql.startsWith('*/', i)) [depth, i] = [depth - 1, i + 2];
        else i += 1;
      }
      if (depth) return null;
    } else if (c === "'" || c === '"') {
      // `E'…'` takes backslash escapes; in the others a quote is doubled.
      const escapes = c === "'" && out[out.length - 1]?.text === 'e' && /[eE]/.test(sql[i - 1] ?? '');
      let text = '';
      for (i += 1; ; i += 1) {
        if (i >= sql.length) return null;
        if (escapes && sql[i] === '\\') i += 1;
        else if (sql[i] === c) {
          if (sql[i + 1] !== c) break;
          i += 1;
        }
        text += sql[i] ?? '';
      }
      i += 1;
      if (escapes) out.pop();
      push(c === '"' ? 'quoted' : 'value', text);
    } else if (c === '$' && /^\$([A-Za-z_]\w*)?\$/.test(sql.slice(i, i + 66))) {
      const tag = /^\$([A-Za-z_]\w*)?\$/.exec(sql.slice(i, i + 66))![0];
      const close = sql.indexOf(tag, i + tag.length);
      if (close < 0) return null;
      push('value', sql.slice(i + tag.length, close));
      i = close + tag.length;
    } else if (/[A-Za-z_\u0080-\uffff]/.test(c)) {
      let j = i + 1;
      while (j < sql.length && /[\w$\u0080-\uffff]/.test(sql[j]!)) j += 1;
      push('word', sql.slice(i, j).toLowerCase());
      i = j;
    } else if (/\d/.test(c)) {
      let j = i + 1;
      while (j < sql.length && /[\d.eE]/.test(sql[j]!)) j += 1;
      push('value', sql.slice(i, j));
      i = j;
    } else {
      const two = sql.slice(i, i + 2);
      const op = ['::', '<=', '>=', '<>', '!=', '||', '->', '~*', '!~'].includes(two) ? two : c;
      push('punct', op);
      i += op.length;
    }
  }
  return out;
}

const words = (list: string) => new Set(list.split(' '));

/** Words a read has no use for. */
const CHANGES = words('insert update delete drop alter create truncate grant revoke merge call do copy lock vacuum into execute prepare listen notify set reset begin commit rollback');
/** Words that open a bracket without being a function. */
const SYNTAX = words(
  'select from where and or not in exists any all some as on join using values union intersect except case when then else by having limit offset lateral array row distinct between like ilike is interval with partition cast extract',
);
/** Words that open a bracket only after the word or bracket they follow. */
const AFTER: Record<string, (before: string) => boolean> = {
  filter: (b) => b === ')',
  over: (b) => b === ')',
  group: (b) => b === 'within',
  materialized: (b) => b === 'as' || b === 'not',
};
/** Never offered to a person to allow: they reach past the project's own tables, or change a run's rights. */
const NEVER_OFFERED = /^(pg_|lo_|dblink|http|set_config$|setval$|nextval$|query_to_xml|database_to_xml|schema_to_xml|table_to_xml|cursor_to_xml)/;
/** Built-in functions that only read. */
const READS = words(
  'count sum avg min max coalesce nullif greatest least now clock_timestamp transaction_timestamp statement_timestamp date_trunc date_part date_bin to_char to_timestamp to_date to_number age make_interval make_date make_timestamp timezone ' +
    'length char_length octet_length lower upper initcap trim btrim ltrim rtrim substring substr replace translate split_part concat concat_ws format left right position strpos starts_with reverse lpad rpad repeat regexp_replace regexp_matches regexp_match regexp_split_to_array string_to_array array_to_string md5 encode decode sha256 ' +
    'array_agg string_agg json_agg jsonb_agg json_object_agg jsonb_object_agg json_build_object jsonb_build_object json_build_array jsonb_build_array to_json to_jsonb row_to_json json_typeof jsonb_typeof jsonb_extract_path jsonb_extract_path_text json_extract_path_text jsonb_array_elements jsonb_array_elements_text json_array_elements jsonb_array_length json_array_length jsonb_each jsonb_each_text jsonb_object_keys jsonb_pretty jsonb_strip_nulls ' +
    'row_number rank dense_rank percent_rank cume_dist ntile lag lead first_value last_value nth_value percentile_cont percentile_disc mode stddev stddev_pop stddev_samp variance var_pop var_samp corr bool_and bool_or every bit_and bit_or ' +
    'round floor ceil ceiling abs sign sqrt power exp ln log mod div random width_bucket generate_series unnest array_length array_position array_remove cardinality ' +
    'current_setting current_database current_schema version pg_size_pretty pg_total_relation_size pg_relation_size pg_database_size pg_table_size pg_indexes_size to_regclass has_table_privilege pg_get_functiondef pg_get_viewdef pg_get_indexdef pg_get_constraintdef obj_description col_description ' +
    'numeric decimal varchar char character int integer bigint smallint float timestamp timestamptz time date text boolean uuid',
);

export interface QueryCheck {
  /** Why it may not be listed, whatever the person allows; null when only the calls are in question. */
  problem: string | null;
  /** Functions it calls that are not known to only read, as written. */
  calls: string[];
}

/** Whether a person may allow a run to call `name`: one of the project's own, by the look of it. */
export const offerable = (name: string): boolean => {
  const [schema, fn] = name.includes('.') ? [name.slice(0, name.indexOf('.')), name.slice(name.indexOf('.') + 1)] : ['public', name];
  return schema === 'public' && !fn.includes('.') && !NEVER_OFFERED.test(fn);
};

export function checkQuery(sql: string): QueryCheck {
  const refuse = (problem: string): QueryCheck => ({ problem, calls: [] });
  if (sql.length > RUN_QUERY_CHARS) return refuse('it is too long');
  if (HIDDEN.test(sql)) return refuse('it has hidden characters');
  const tokens = lex(sql);
  if (!tokens) return refuse('a quote or comment in it is not closed');
  const first = tokens.find((t) => t.text !== '(');
  if (!first || first.kind !== 'word' || (first.text !== 'select' && first.text !== 'with')) return refuse('it does not only read');
  const end = tokens.findIndex((t) => t.kind === 'punct' && t.text === ';');
  if (end >= 0 && tokens.slice(end).some((t) => t.text !== ';')) return refuse('it is more than one statement');
  const calls = new Set<string>();
  for (const [i, t] of tokens.entries()) {
    if (t.kind === 'word' && CHANGES.has(t.text)) return refuse('it can change something');
    if (tokens[i + 1]?.text !== '(' || (t.kind !== 'word' && t.kind !== 'quoted')) continue;
    const before = tokens[i - 1]?.text ?? '';
    const qualified = before === '.';
    if (t.kind === 'word' && !qualified && (SYNTAX.has(t.text) || AFTER[t.text]?.(before))) continue;
    if (!qualified && namesColumns(tokens, i)) continue;
    const ours = !qualified || tokens[i - 2]?.text === 'pg_catalog';
    if (!ours || !READS.has(t.text)) calls.add(`${qualified ? `${tokens[i - 2]?.text}.` : ''}${t.text.slice(0, 60)}`);
  }
  return { problem: null, calls: [...calls] };
}

/** Why a run nobody watches may not have this query listed, given what the person allows it to call; null when it may. */
export function queryProblem(sql: string, allowed: ReadonlySet<string> = new Set()): string | null {
  const { problem, calls } = checkQuery(sql);
  if (problem) return problem;
  const call = calls.find((c) => !(allowed.has(c) && offerable(c)));
  return call === undefined ? null : `it calls ${call}(), which may change something`;
}

/**
 * Whether the bracket after `tokens[at]` is a list of column names, not a
 * call: `with name (a) as (`, `, name (a) as (` after another such query, or
 * an alias `as name (a)`.
 */
function namesColumns(tokens: readonly SqlToken[], at: number): boolean {
  let i = at + 2;
  for (; tokens[i] && tokens[i]!.text !== ')'; i += 1) if (tokens[i]!.kind !== 'word' && tokens[i]!.kind !== 'quoted' && tokens[i]!.text !== ',') return false;
  if (i === at + 2) return false;
  const [before, earlier] = [tokens[at - 1]?.text, tokens[at - 2]?.text];
  if (before === 'as') return true;
  if (before !== 'with' && before !== 'recursive' && !(before === ',' && earlier === ')')) return false;
  // A named query's columns are followed by its body.
  let next = i + 1;
  if (tokens[next]?.text !== 'as') return false;
  next += 1;
  while (tokens[next]?.text === 'not' || tokens[next]?.text === 'materialized') next += 1;
  return tokens[next]?.text === '(';
}
