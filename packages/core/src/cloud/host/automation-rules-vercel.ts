import { canonicalJson } from '../encoding.js';
import { extraKey, isObject, jsonBody, params, refuse, windowRefusal, type RuleContext, type VendorRequest, type Verdict } from './automation-verdict.js';

/**
 * Vercel's API, as `vercel metrics` uses it (measured with CLI 59.10.0): who
 * the token is, the team, a project by name, a metric's schema, and the metrics
 * query itself. A team token can also write, so nothing else passes.
 */

const ID = /^[A-Za-z0-9._-]{1,200}$/;
const plainId = (v: unknown): v is string => typeof v === 'string' && ID.test(v) && v !== '.' && v !== '..';

const teamCut = (teamId: string) => (answer: unknown) => {
  if (!isObject(answer) || answer.id !== teamId) return null;
  return { id: answer.id, slug: answer.slug, name: answer.name };
};

const AGGREGATE_KEYS = ['metric', 'aggregation', 'per', 'normalize', 'dimensions', 'filter'];
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const count = (v: unknown, max: number): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0 && v <= max;

/** The older body (platform metrics): the query without its time, or why it may not go on. */
function legacyQuery(body: Record<string, unknown>, ctx: RuleContext, maxMinutes: number): { fixed: Record<string, unknown> } | { reason: string } {
  const extra = extraKey(body, ['scope', 'metric', 'aggregation', 'startTime', 'endTime', 'granularity', 'bucketTimezone', 'groupBy', 'filter', 'limit', 'orderBy', 'orderDirection']);
  if (extra) return { reason: `${extra.slice(0, 40)} is not allowed in a metrics query` };
  const { startTime, endTime, granularity, ...fixed } = body;
  const bad = windowRefusal(startTime, endTime, maxMinutes, ctx.now);
  if (bad) return { reason: bad };
  // The bucket size follows the width of the window, so it is part of the time, not of the query.
  const unit = isObject(granularity) ? Object.keys(granularity) : [];
  if (unit.length !== 1 || !['minutes', 'hours', 'days'].includes(unit[0]!) || !count((granularity as Record<string, unknown>)[unit[0]!], 1440)) return { reason: 'the bucket size is not one the CLI sends' };
  if (!plainId(body.metric) || typeof body.aggregation !== 'string') return { reason: 'a metrics query names a metric and an aggregation' };
  if (body.filter !== undefined && typeof body.filter !== 'string') return { reason: 'the filter is not text' };
  if (body.groupBy !== undefined && !isStrings(body.groupBy)) return { reason: 'groupBy is not a list of names' };
  if (!count(body.limit, 1000)) return { reason: 'the row limit is missing or over 1000' };
  const scope = body.scope as Record<string, unknown>;
  if (scope.type !== 'owner' && scope.type !== 'project') return { reason: 'the scope is not a team or its projects' };
  return { fixed };
}

/** The newer body (custom metrics), the same way. */
function canonicalQuery(body: Record<string, unknown>, ctx: RuleContext, maxMinutes: number): { fixed: Record<string, unknown> } | { reason: string } {
  const extra = extraKey(body, ['scope', 'timeRange', 'bucketSeconds', 'groupBy', 'filter', 'metrics', 'outputs', 'seriesSelection']);
  if (extra) return { reason: `${extra.slice(0, 40)} is not allowed in a metrics query` };
  const { timeRange, bucketSeconds, ...fixed } = body;
  if (!isObject(timeRange) || extraKey(timeRange, ['start', 'end'])) return { reason: 'the time range is a start and an end' };
  // The CLI rounds both ends out to a whole bucket, so a bucket is small beside the window.
  const maxBucket = Math.max(60, Math.floor((maxMinutes * 60) / 10));
  if (!count(bucketSeconds, maxBucket)) return { reason: 'the bucket is too large for the approved time window' };
  const bad = windowRefusal(timeRange.start, timeRange.end, maxMinutes, ctx.now, 2 * bucketSeconds * 1000);
  if (bad) return { reason: bad };
  if (body.filter !== undefined && typeof body.filter !== 'string') return { reason: 'the filter is not text' };
  if (body.groupBy !== undefined && !isStrings(body.groupBy)) return { reason: 'groupBy is not a list of names' };
  const metrics = body.metrics;
  if (!isObject(metrics) || Object.keys(metrics).length === 0) return { reason: 'a metrics query names a metric' };
  for (const one of Object.values(metrics)) {
    if (!isObject(one) || extraKey(one, AGGREGATE_KEYS) || !plainId(one.metric)) return { reason: 'a metric is not in the form the CLI sends' };
  }
  if (!isStrings(body.outputs)) return { reason: 'outputs is not a list of names' };
  const series = body.seriesSelection;
  if (series !== undefined && (!isObject(series) || extraKey(series, ['limit', 'mode', 'rankBy']) || !count(series.limit, 1000))) return { reason: 'the row limit is missing or over 1000' };
  return { fixed };
}

/** The scope names the approved team and, at most, a list of its approved projects. None: the whole team. */
function scopeProjects(scope: unknown, teamId: string, approved: (id: string) => boolean): { projects: string[] } | { reason: string } {
  if (!isObject(scope)) return { reason: 'a metrics query has a scope' };
  const extra = extraKey(scope, ['type', 'ownerId', 'projectIds']);
  if (extra) return { reason: `${extra.slice(0, 40)} is not allowed in a scope` };
  if (scope.ownerId !== teamId) return { reason: 'that is not the approved team' };
  const ids = scope.projectIds;
  if (ids === undefined) return { projects: [] };
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 50 || !ids.every(plainId)) return { reason: 'the scope’s projects are not a list of ids' };
  if (!ids.every(approved)) return { reason: 'that is not an approved project' };
  return { projects: ids };
}

export function judgeVercel(req: VendorRequest, ctx: RuleContext): Verdict {
  const limits = ctx.grant.limits.vercel;
  if (!limits) return refuse('no Vercel team is approved for this automation');
  const teamId = limits.teamId;
  if (!plainId(teamId)) return refuse('the approved team is not a team id');
  const approved = (id: string): boolean => limits.allProjects === true || (limits.projects ?? []).includes(id);
  const team = req.query.getAll('teamId');
  if (team.some((t) => t !== teamId) || team.length > 1) return refuse('that is not the approved team');
  const scoped = team.length === 1;

  const get = req.method === 'GET';
  if (get && req.body.length > 0) return refuse('a read carries no body');
  const only = (allowed: string[]) => params(req.query, ['teamId', ...allowed]);
  const send = (path: string, values: Map<string, string>): { method: 'GET'; path: string; query: string } => {
    const query = new URLSearchParams([...values]).toString();
    return { method: 'GET', path, query: query ? `?${query}` : '' };
  };

  // Who the token is. The host says it: a user record holds an email and more, and the CLI needs none of it.
  if (get && req.path === '/v2/user') {
    const read = only([]);
    if ('reason' in read) return refuse(read.reason);
    return { ok: true, answer: { user: { id: 'automation', username: 'automation', name: 'automation', email: '', version: 'northstar', defaultTeamId: teamId } } };
  }

  // The team, by `--scope` (a list) or by id. Either way only the approved one is asked for.
  const teamPath = `/v2/teams/${teamId}`;
  if (get && (req.path === '/v1/teams' || req.path === '/v2/teams')) {
    const read = only(['limit', 'next', 'since', 'until']);
    if ('reason' in read) return refuse(read.reason);
    return {
      ok: true,
      send: send(teamPath, new Map()),
      cut: (answer) => {
        const found = teamCut(teamId)(answer);
        return found ? { teams: [found], pagination: { count: 1, next: null, prev: null } } : null;
      },
    };
  }
  const byId = /^(?:\/v[12])?\/teams\/([^/]+)$/.exec(req.path);
  if (get && byId) {
    if (byId[1] !== teamId) return refuse('that is not the approved team');
    const read = only([]);
    if ('reason' in read) return refuse(read.reason);
    return { ok: true, send: send(teamPath, new Map()), cut: teamCut(teamId) };
  }

  const project = /^\/v9\/projects\/([^/]+)$/.exec(req.path);
  if (get && project) {
    if (!plainId(project[1]) || !scoped) return refuse('a project is looked up by its name or id in the approved team');
    const read = only([]);
    if ('reason' in read) return refuse(read.reason);
    return {
      ok: true,
      send: send(req.path, read.values),
      // The full record holds environment variables and bypass secrets. One that is not approved gives nothing.
      cut: (answer) => (isObject(answer) && answer.accountId === teamId && typeof answer.id === 'string' && approved(answer.id) ? { id: answer.id, name: answer.name, accountId: answer.accountId } : null),
    };
  }

  const schema = /^\/v2\/observability\/schema\/([^/]+)$/.exec(req.path);
  if (get && (schema || req.path === '/metrics/v1')) {
    if (!scoped || (schema && !plainId(schema[1]))) return refuse('a metric’s schema is read in the approved team');
    const read = only(schema ? [] : ['limit', 'kind', 'search', 'activeSince', 'cursor']);
    if ('reason' in read) return refuse(read.reason);
    return { ok: true, send: send(req.path, read.values) };
  }

  const legacy = req.path === '/v2/observability/query';
  if (req.method === 'POST' && (legacy || req.path === '/metrics/v1')) {
    const read = only([]);
    if ('reason' in read) return refuse(read.reason);
    if (!scoped) return refuse('a metrics query runs in the approved team');
    const body = jsonBody(req.body);
    if (!body) return refuse('the body is not a JSON object');
    const scope = scopeProjects(body.scope, teamId, approved);
    if ('reason' in scope) return refuse(scope.reason);
    const judged = (legacy ? legacyQuery : canonicalQuery)(body, ctx, limits.maxWindowMinutes);
    if ('reason' in judged) return refuse(judged.reason);
    let text: string;
    try {
      text = canonicalJson({ path: req.path, ...judged.fixed });
    } catch {
      return refuse('the query holds a number that is not whole');
    }
    return {
      ok: true,
      send: { method: 'POST', path: req.path, query: `?teamId=${teamId}`, body: JSON.stringify(body) },
      query: { kind: 'metrics', project: scope.projects.join(','), text },
    };
  }

  return refuse('that endpoint is not one an automation may use');
}
