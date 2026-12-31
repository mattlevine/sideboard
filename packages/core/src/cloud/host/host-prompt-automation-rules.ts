/**
 * What a prompt automation's run may ask Vercel and Supabase with its token
 * (docs/system/cloud-automations-prompts.md). Reads only, inside the limits and
 * the queries its approval names; anything not expressly allowed is refused. It
 * is the command automations' rules, with what an agent's run needs besides and
 * held tighter where nothing was recorded from a test run.
 */
import { cloudQueryProblem, readOnlyQuery } from '../automation/query-statement.js';
import { queryAllowed, type RunConnection, type RunUses } from '../automation/run-uses.js';
import type { AutomationLimits } from '../automation/types.js';
import { judgeSupabase } from './automation-rules-supabase.js';
import { judgeVercel } from './automation-rules-vercel.js';
import { extraKey, isObject, jsonBody, params, refuse, windowRefusal, type VendorRequest, type Verdict } from './automation-verdict.js';

export type RunRuleContext = { uses: Pick<RunUses, 'limits' | 'queries'>; now: number };

type VercelLimits = NonNullable<AutomationLimits['vercel']>;
type SupabaseLimits = NonNullable<AutomationLimits['supabase']>;

const ID = /^[A-Za-z0-9._-]{1,200}$/;
const plainId = (v: unknown): v is string => typeof v === 'string' && ID.test(v) && v !== '.' && v !== '..';

const approved = (limits: VercelLimits, projectId: unknown): boolean => plainId(projectId) && (limits.allProjects === true || limits.projects.includes(projectId));

/** The team once, and nothing else. */
const inTeam = (req: VendorRequest, teamId: string): boolean => [...req.query].length === 1 && req.query.get('teamId') === teamId;

/**
 * A metrics or log query over the whole team, which `--all` sends as a scope
 * with no projects, reads every project however few were confirmed. It is sent
 * over the confirmed ones, named as `--project` names one, unless every project
 * was approved.
 */
function narrowed(req: VendorRequest, limits: VercelLimits): VendorRequest {
  if (limits.allProjects === true || req.method !== 'POST' || (req.path !== '/metrics/v1' && req.path !== '/v1/observability/events')) return req;
  const body = jsonBody(req.body);
  const scope = body?.scope;
  if (!body || !isObject(scope) || scope.type !== undefined || scope.projectIds !== undefined || limits.projects.length === 0) return req;
  return { ...req, body: Buffer.from(JSON.stringify({ ...body, scope: { ...scope, projectIds: limits.projects } })) };
}

/** `vercel logs`: one kind of event, of approved projects, over an approved window. */
function vercelLogs(req: VendorRequest, limits: VercelLimits, now: number): Verdict {
  const { teamId } = limits;
  if (req.method !== 'POST') return refuse('a log query is a POST');
  if (!inTeam(req, teamId)) return refuse('a log query runs in the approved team');
  const body = jsonBody(req.body);
  if (!body) return refuse('the body is not a JSON object');
  const extra = extraKey(body, ['event', 'scope', 'timeRange', 'select', 'order', 'limit', 'filter']);
  if (extra) return refuse(`${extra.slice(0, 40)} is not allowed in a log query`);
  if (body.event !== 'vercel.log') return refuse('only the request and runtime logs are read');
  const { scope, timeRange, select, order, limit, filter } = body;
  if (!isObject(scope) || extraKey(scope, ['ownerId', 'projectIds']) || scope.ownerId !== teamId) return refuse('that is not the approved team');
  const ids = scope.projectIds;
  // None is the whole team, and only where every project was approved.
  if (ids !== undefined || limits.allProjects !== true) {
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > 50) return refuse('a log query names its projects');
    if (!ids.every((id) => approved(limits, id))) return refuse('that is not an approved project');
  }
  if (!isObject(timeRange) || extraKey(timeRange, ['start', 'end'])) return refuse('the time range is a start and an end');
  const bad = windowRefusal(timeRange.start, timeRange.end, limits.maxWindowMinutes, now);
  if (bad) return refuse(bad);
  if (!Array.isArray(select) || select.length > 50 || !select.every((f) => typeof f === 'string' && /^[A-Za-z][A-Za-z0-9_.]{0,63}$/.test(f))) return refuse('select is not a list of field names');
  if (order !== undefined && order !== 'asc' && order !== 'desc') return refuse('the order is asc or desc');
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) return refuse('the row limit is missing or over 1000');
  if (filter !== undefined && (typeof filter !== 'string' || filter.length > 4000)) return refuse('the filter is not text');
  return { ok: true, send: { method: 'POST', path: req.path, query: `?teamId=${teamId}`, body: JSON.stringify(body) } };
}

/** The deployment `vercel logs <url or id>` looks up: which project it is, and nothing of its settings. */
function vercelDeployment(req: VendorRequest, limits: VercelLimits): Verdict {
  if (req.method !== 'GET' || req.body.length > 0) return refuse('a deployment is only looked up');
  if (!inTeam(req, limits.teamId)) return refuse('a deployment is looked up in the approved team');
  return {
    ok: true,
    send: { method: 'GET', path: req.path, query: `?teamId=${limits.teamId}` },
    cut: (answer) => {
      if (!isObject(answer) || answer.ownerId !== limits.teamId || !approved(limits, answer.projectId)) return null;
      const { id, url, name, projectId, ownerId, readyState, target } = answer;
      return { id, url, name, projectId, ownerId, readyState, target };
    },
  };
}

/** `--scope <slug>`: asked of the approved team, and answered only when that team has the slug. */
function teamBySlug(req: VendorRequest, limits: VercelLimits, slug: string): Verdict {
  if (req.body.length > 0) return refuse('a read carries no body');
  const read = params(req.query, []);
  if ('reason' in read) return refuse(read.reason);
  return {
    ok: true,
    send: { method: 'GET', path: `/v2/teams/${limits.teamId}`, query: '' },
    cut: (answer) => (isObject(answer) && answer.id === limits.teamId && answer.slug === slug ? { id: answer.id, slug: answer.slug, name: answer.name } : null),
  };
}

function vercel(asked: VendorRequest, limits: VercelLimits, ctx: RunRuleContext): Verdict {
  const req = narrowed(asked, limits);
  if (!plainId(limits.teamId)) return refuse('the approved team is not a team id');
  if (req.path === '/v1/observability/events') return vercelLogs(req, limits, ctx.now);
  if (/^\/v13\/deployments\/[^/]+$/.test(req.path)) return plainId(req.path.split('/')[3]) ? vercelDeployment(req, limits) : refuse('that is not a deployment');
  const slug = /^(?:\/v[12])?\/teams\/([^/]+)$/.exec(req.path)?.[1];
  if (req.method === 'GET' && plainId(slug) && slug !== limits.teamId && !slug.startsWith('team_')) return teamBySlug(req, limits, slug);

  const verdict = judgeVercel(req, { grant: { limits: ctx.uses.limits! }, now: ctx.now });
  // What was not narrowed: a scope of the owner is the whole team whatever it lists.
  if (verdict.ok && 'query' in verdict && verdict.query?.kind === 'metrics' && limits.allProjects !== true) {
    const scope = jsonBody(req.body)?.scope as { type?: unknown } | undefined;
    if (verdict.query.project === '' || scope?.type === 'owner') return refuse('name the approved projects: a query over the whole team was not approved');
  }
  return verdict;
}

const DATABASE = /^\/v1\/projects\/([a-z0-9]{1,40})\/database\/query$/;
const LOGS_ALL = /^(\/v1\/projects\/[a-z0-9]{1,40}\/analytics\/endpoints\/logs)\.all$/;

/** One of the approved queries, word for word, sent so it cannot write. */
function database(req: VendorRequest, project: string, limits: SupabaseLimits, ctx: RunRuleContext): Verdict {
  if (!limits.projects.includes(project)) return refuse('that project is not one of the approved projects');
  if (req.method !== 'POST') return refuse('a SQL query is a POST');
  if ([...req.query].length > 0) return refuse('a SQL query takes no parameters in its address');
  const body = jsonBody(req.body);
  if (!body) return refuse('the body is not a JSON object');
  const extra = extraKey(body, ['query', 'read_only', 'parameters', 'disable_statement_timeout']);
  if (extra) return refuse(`${extra.slice(0, 40)} is not allowed in a SQL query`);
  if (body.read_only !== undefined && body.read_only !== true) return refuse('read_only may not be false');
  if (body.parameters !== undefined && !(Array.isArray(body.parameters) && body.parameters.length === 0)) return refuse('query parameters are not allowed');
  if (body.disable_statement_timeout !== undefined && body.disable_statement_timeout !== false) return refuse('the statement timeout may not be disabled');
  const text = body.query;
  if (typeof text !== 'string') return refuse('there is no SQL text');
  const query = { kind: 'sql' as const, project, text };
  if (!queryAllowed(query, ctx.uses.queries)) return refuse('that is not one of the approved queries, word for word');
  const problem = cloudQueryProblem(text);
  if (problem) return refuse(`the query cannot be sent: ${problem}`);
  return { ok: true, send: { method: 'POST', path: req.path, query: '', body: JSON.stringify({ query: readOnlyQuery(text), read_only: true }) }, query };
}

function supabase(req: VendorRequest, limits: SupabaseLimits, ctx: RunRuleContext): Verdict {
  const db = DATABASE.exec(req.path);
  if (db) return database(req, db[1]!, limits, ctx);
  const rules = { grant: { limits: ctx.uses.limits! }, now: ctx.now };
  const all = LOGS_ALL.exec(req.path);
  if (!all) return judgeSupabase(req, rules);
  // The analytics logs endpoint under its other name, held to the same window.
  const verdict = judgeSupabase({ ...req, path: all[1]! }, rules);
  return verdict.ok && 'send' in verdict ? { ...verdict, send: { ...verdict.send, path: req.path } } : verdict;
}

export function judgeRunRequest(service: RunConnection, req: VendorRequest, ctx: RunRuleContext): Verdict {
  if (service === 'vercel') {
    const limits = ctx.uses.limits?.vercel;
    return limits ? vercel(req, limits, ctx) : refuse('no Vercel team is approved for this automation');
  }
  const limits = ctx.uses.limits?.supabase;
  return limits ? supabase(req, limits, ctx) : refuse('no Supabase project is approved for this automation');
}
