import { extraKey, jsonBody, isObject, params, refuse, windowRefusal, type RuleContext, type VendorRequest, type Verdict } from './automation-verdict.js';

/**
 * Supabase's Management API, as a cloud automation may use it: a read-only SQL
 * query, the Auth config cut to the approved fields, and a logs query, each for
 * a named project. Anything else is refused.
 */

const PATH = /^\/v1\/projects\/([a-z0-9]{1,40})\/(database\/query|config\/auth|analytics\/endpoints\/logs)$/;
/** The longest SQL text a version may send. */
const MAX_SQL = 100_000;

const sqlText = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= MAX_SQL;

function cutSettings(fields: readonly string[]) {
  return (answer: unknown): unknown | null => {
    if (!isObject(answer)) return null;
    // Own keys only: a field named `__proto__` or `constructor` gets nothing that was not in the answer.
    return Object.fromEntries(fields.filter((f) => Object.prototype.hasOwnProperty.call(answer, f)).map((f) => [f, answer[f]]));
  };
}

export function judgeSupabase(req: VendorRequest, ctx: RuleContext): Verdict {
  const limits = ctx.grant.limits.supabase;
  if (!limits) return refuse('no Supabase project is approved for this automation');
  const match = PATH.exec(req.path);
  if (!match) return refuse('that endpoint is not one an automation may use');
  const [, project, endpoint] = match as unknown as [string, string, string];
  if (!limits.projects.includes(project)) return refuse('that project is not one of the approved projects');

  if (endpoint === 'database/query') {
    if (req.method !== 'POST') return refuse('a SQL query is a POST');
    if ([...req.query].length > 0) return refuse('a SQL query takes no parameters in its address');
    const body = jsonBody(req.body);
    if (!body) return refuse('the body is not a JSON object');
    const extra = extraKey(body, ['query', 'read_only', 'parameters', 'disable_statement_timeout']);
    if (extra) return refuse(`${extra.slice(0, 40)} is not allowed in a SQL query`);
    if (body.read_only !== true) return refuse('read_only must be true');
    // A parameter would be a value the pinned text does not show.
    if (body.parameters !== undefined && !(Array.isArray(body.parameters) && body.parameters.length === 0)) return refuse('query parameters are not allowed');
    if (body.disable_statement_timeout !== undefined && body.disable_statement_timeout !== false) return refuse('the statement timeout may not be disabled');
    if (!sqlText(body.query)) return refuse('there is no SQL text');
    const send = { query: body.query, read_only: true, ...(body.disable_statement_timeout === false ? { disable_statement_timeout: false } : {}) };
    return {
      ok: true,
      send: { method: 'POST', path: req.path, query: '', body: JSON.stringify(send) },
      query: { kind: 'sql', project, text: body.query },
    };
  }

  if (req.method !== 'GET') return refuse('only reading is allowed there');
  if (req.body.length > 0) return refuse('a read carries no body');

  if (endpoint === 'config/auth') {
    if ([...req.query].length > 0) return refuse('the project setting takes no parameters');
    return {
      ok: true,
      send: { method: 'GET', path: req.path, query: '' },
      query: { kind: 'setting', project, text: 'config/auth' },
      cut: cutSettings(limits.settingFields),
    };
  }

  const read = params(req.query, ['sql', 'iso_timestamp_start', 'iso_timestamp_end']);
  if ('reason' in read) return refuse(read.reason);
  const sql = read.values.get('sql');
  const start = read.values.get('iso_timestamp_start');
  const end = read.values.get('iso_timestamp_end');
  if (!sqlText(sql)) return refuse('there is no logs query text');
  const bad = windowRefusal(start, end, limits.maxWindowMinutes, ctx.now);
  if (bad) return refuse(bad);
  const query = new URLSearchParams({ sql, iso_timestamp_start: start!, iso_timestamp_end: end! });
  return { ok: true, send: { method: 'GET', path: req.path, query: `?${query}` }, query: { kind: 'log', project, text: sql } };
}
