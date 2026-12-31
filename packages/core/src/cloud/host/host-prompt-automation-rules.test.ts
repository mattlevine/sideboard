import { describe, expect, it } from 'vitest';
import type { AutomationLimits } from '../automation/types.js';
import type { VendorRequest, Verdict } from './automation-verdict.js';
import { judgeRunRequest } from './host-prompt-automation-rules.js';

const TEAM = 'team_madeup1';
const PROJECT = 'prj_madeup1';
const NOW = Date.parse('2027-01-04T12:00:00Z');
const limits = (vercel: Partial<NonNullable<AutomationLimits['vercel']>> = {}): AutomationLimits => ({
  vercel: { teamId: TEAM, projects: [PROJECT], maxWindowMinutes: 1440, ...vercel },
  supabase: { projects: ['madeupref'], settingFields: ['site_url'], maxWindowMinutes: 1440 },
  maxRequestsPerRun: 10,
});

const request = (method: string, url: string, body?: unknown): VendorRequest => {
  const at = new URL(url, 'https://vendor.invalid');
  return { method, path: at.pathname, query: at.searchParams, body: body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body)) };
};
const vercel = (method: string, url: string, body?: unknown, of = limits()) => judgeRunRequest('vercel', request(method, url, body), { uses: { limits: of, queries: [] }, now: NOW });
const supabase = (method: string, url: string, body?: unknown) => judgeRunRequest('supabase', request(method, url, body), { uses: { limits: limits(), queries: [] }, now: NOW });
const sent = (v: Verdict) => (v.ok && 'send' in v ? `${v.send.method} ${v.send.path}${v.send.query}` : v.ok ? 'answered' : `refused: ${v.reason}`);
const cut = (v: Verdict, answer: unknown) => (v.ok && 'send' in v ? v.cut!(answer) : 'refused');

/** As `vercel logs` sends it (measured with CLI 69.11.1). */
const logs = (over: Record<string, unknown> = {}) => ({
  event: 'vercel.log',
  scope: { ownerId: TEAM, projectIds: [PROJECT] },
  timeRange: { start: '2027-01-04T11:30:00.000Z', end: '2027-01-04T12:00:00.000Z' },
  select: ['projectId', 'requestPath', 'level', 'message'],
  order: 'desc',
  limit: 100,
  filter: '((level:error) AND (timeout))',
  ...over,
});
const LOGS = `/v1/observability/events?teamId=${TEAM}`;

/** As `vercel metrics … --all` sends it: no projects in the scope. */
const metrics = {
  scope: { ownerId: TEAM },
  timeRange: { start: '2027-01-04T11:00:00.000Z', end: '2027-01-04T12:00:00.000Z' },
  bucketSeconds: 60,
  metrics: { value: { metric: 'vercel.request.count', aggregation: 'sum' } },
  outputs: ['value'],
};

describe('what a run may ask Vercel', () => {
  it('reads the logs of approved projects, over an approved window', () => {
    expect(sent(vercel('POST', LOGS, logs()))).toBe(`POST ${LOGS}`);
    for (const over of [
      { event: 'vercel.audit' },
      { scope: { ownerId: TEAM } },
      { scope: { ownerId: TEAM, projectIds: ['prj_other'] } },
      { scope: { ownerId: 'team_other', projectIds: [PROJECT] } },
      { timeRange: { start: '2027-01-02T12:00:00.000Z', end: '2027-01-04T12:00:00.000Z' } },
      { select: ['a b'] },
      { limit: 5000 },
      { rollup: true },
    ]) {
      expect(vercel('POST', LOGS, logs(over)).ok, JSON.stringify(over)).toBe(false);
    }
    expect(vercel('POST', `/v1/observability/events?teamId=team_other`, logs()).ok).toBe(false);
    expect(vercel('GET', LOGS).ok).toBe(false);
  });

  it('asks the whole team only where every project was approved', () => {
    const url = `/metrics/v1?teamId=${TEAM}`;
    expect(vercel('POST', url, metrics).ok).toBe(false);
    expect(sent(vercel('POST', url, metrics, limits({ allProjects: true })))).toBe(`POST ${url}`);
    expect(vercel('POST', url, { ...metrics, scope: { ownerId: 'team_other' } }, limits({ allProjects: true })).ok).toBe(false);
    // An owner scope is the team, whatever projects it lists.
    const listed = { ...metrics, scope: { type: 'owner', ownerId: TEAM, projectIds: [PROJECT] } };
    expect(vercel('POST', url, listed).ok).toBe(false);
    expect(vercel('POST', url, listed, limits({ allProjects: true })).ok).toBe(true);
    expect(vercel('POST', url, { ...metrics, scope: { type: 'project', ownerId: TEAM, projectIds: [PROJECT] } }).ok).toBe(true);
  });

  it('looks a team up by its slug, and hears of the approved one only', () => {
    const v = vercel('GET', '/teams/demo-team');
    expect(sent(v)).toBe(`GET /v2/teams/${TEAM}`);
    expect(cut(v, { id: TEAM, slug: 'demo-team', name: 'Demo', secret: 'no' })).toEqual({ id: TEAM, slug: 'demo-team', name: 'Demo' });
    expect(cut(v, { id: TEAM, slug: 'another', name: 'Demo' })).toBeNull();
    expect(vercel('GET', '/teams/team_other').ok).toBe(false);
  });

  it('learns which project a deployment is, and nothing else of it', () => {
    const v = vercel('GET', `/v13/deployments/demo-abc.vercel.app?teamId=${TEAM}`);
    const deployment = { id: 'dpl_1', url: 'demo-abc.vercel.app', name: 'demo', projectId: PROJECT, ownerId: TEAM, readyState: 'READY', target: 'production', env: ['SECRET'] };
    expect(cut(v, deployment)).toEqual({ id: 'dpl_1', url: 'demo-abc.vercel.app', name: 'demo', projectId: PROJECT, ownerId: TEAM, readyState: 'READY', target: 'production' });
    expect(cut(v, { ...deployment, projectId: 'prj_other' })).toBeNull();
    expect(cut(v, { ...deployment, ownerId: 'team_other' })).toBeNull();
    expect(vercel('GET', '/v13/deployments/x').ok).toBe(false);
    expect(vercel('DELETE', `/v13/deployments/x?teamId=${TEAM}`).ok).toBe(false);
  });
});

describe('what a run may ask Supabase', () => {
  it('reads logs under either name of the endpoint, over an approved window', () => {
    const window = 'iso_timestamp_start=2027-01-04T11:00:00Z&iso_timestamp_end=2027-01-04T12:00:00Z&sql=select+1';
    for (const name of ['logs', 'logs.all']) {
      const path = `/v1/projects/madeupref/analytics/endpoints/${name}`;
      expect(sent(supabase('GET', `${path}?${window}`))).toContain(`GET ${path}?`);
      expect(supabase('GET', `/v1/projects/otherref/analytics/endpoints/${name}?${window}`).ok).toBe(false);
      expect(supabase('GET', `${path}?sql=select+1`).ok).toBe(false);
    }
  });

  it('sends no query the approval does not hold', () => {
    expect(supabase('POST', '/v1/projects/madeupref/database/query', { query: 'select 1', read_only: true }).ok).toBe(false);
    expect(supabase('POST', '/v1/projects/madeupref/database/query/read-only', { query: 'select 1' }).ok).toBe(false);
  });
});
