import { describe, expect, it } from 'vitest';
import { judgeConnection, pathForms, type ConnectionVerdict, type VendorRead } from './host/connection-rules.js';

/** The cloud host's rules for a connected Vercel or Supabase account (docs/system/self-hosted-cloud.md §28.4). */

type Service = 'vercel' | 'supabase';
const judge = (service: Service, method: string, url: string, shared = true): ConnectionVerdict => {
  const [path, search] = url.split('?');
  return judgeConnection({ service, method, path: path!, query: new URLSearchParams(search ?? ''), shared });
};
const refused = (service: Service, method: string, url: string, shared = true) => judge(service, method, url, shared).kind === 'refuse';
/** Each line is `METHOD /path`. */
const calls = (lines: string) => lines.trim().split('\n').map((l) => l.trim().split(' ') as [string, string]);

/** Every route that destroys a project, team or account, or hands a project to someone else. */
const DESTROYS: Record<Service, [string, string][]> = {
  vercel: calls(`
    DELETE /v9/projects/prj_1
    DELETE /v2/projects/my-app
    DELETE /projects/prj_1
    DELETE /v1/teams/team_1
    DELETE /teams/team_1
    DELETE /v1/organizations/org_1/teams/team_1
    DELETE /v1/user
    DELETE /v1/integrations/installations/icfg_1/resources/res_1
    DELETE /v1/installations/icfg_1/resources/res_1
    DELETE /v1/integrations/configuration/icfg_1
    DELETE /v1/storage/stores/integration/store_1
    DELETE /v1/storage/stores/store_1
    POST /v2/integrations/installations/icfg_1/uninstall
    POST /v1/projects/prj_1/transfer-request
    POST /projects/prj_1/transfer-request
    PUT /v9/projects/transfer-request/code123
    PATCH /v9/projects/prj_1/expiration
    PUT /v9/projects/prj_1/expiration
    POST /v1/projects/prj_1/expiration
    DELETE /v1/something-added-later/x
  `),
  supabase: calls(`
    DELETE /v1/projects/abcdefghijklmnopqrst
    DELETE /v2/projects/abcdefghijklmnopqrst
    DELETE /v1/organizations/my-org
    DELETE /v1/something-added-later/x
    POST /v2/projects/abcdefghijklmnopqrst/transfers
    POST /v1/projects/abcdefghijklmnopqrst/transfer
    POST /v1/organizations/my-org/transfers
    POST /v1/projects/abcdefghijklmnopqrst/claim-token
    POST /v1/organizations/my-org/project-claim/tok
    DELETE /platform/projects/abcdefghijklmnopqrst
    POST /platform/projects/abcdefghijklmnopqrst/pause
    GET /platform/projects
  `),
};

/** Ways to write the same path that a forgiving server would still route. */
const disguises = (path: string) => [path, `${path}/`, `/${path}`, path.toUpperCase(), path.replace(/e/g, '%65'), path.replace(/\/(?=[^/]*$)/, '%2F')];

describe('nothing deletes or moves a project', () => {
  for (const service of ['vercel', 'supabase'] as const) {
    it(`${service}: every destroying route is refused, whosever token it carries`, () => {
      for (const [method, path] of DESTROYS[service]) {
        for (const p of disguises(path)) {
          expect.soft(refused(service, method, p, true), `shared ${method} ${p}`).toBe(true);
          expect.soft(refused(service, method, p, false), `own ${method} ${p}`).toBe(true);
        }
      }
    });
  }

  it('refuses a path a server could read a third way, a method it does not know, and a method override', () => {
    for (const path of ['/v9/projects/a/../../x', '/v9/./projects', '/v9/projects/%2e%2e/x', '/v9/projects/%252F', '/v9/projects;x', '/v9\\projects', '/v9/projects/%zz', '/v9/projects/a%00', '/v9/projects/a%23b', '/v9/projects/a%3f', 'v9/projects']) {
      expect.soft(pathForms(path), path).toBeNull();
      expect.soft(refused('vercel', 'GET', path), path).toBe(true);
    }
    expect(refused('vercel', 'PURGE', '/v9/projects/a')).toBe(true);
    expect(refused('vercel', 'POST', '/v9/projects/a?_method=DELETE')).toBe(true);
    expect(refused('vercel', 'DELETE', '/v9/projects/%C4%B1')).toBe(true);
  });

  it('refuses a new or changed project that is given a date to delete itself', () => {
    for (const [method, path] of calls(`
      POST /v11/projects
      PATCH /v9/projects/prj_1
    `)) {
      const verdict = judge('vercel', method, path, false);
      if (verdict.kind !== 'forward' || !verdict.body) throw new Error(`${method} ${path} is not read`);
      expect(verdict.body({ name: 'a', framework: 'nextjs' })).toBeNull();
      expect(verdict.body({ name: 'a', expiration: { at: 1 } })).not.toBeNull();
      expect(verdict.body({ resourceConfig: [{ Expiration: null }] })).not.toBeNull();
    }
  });

  const vendor = (branchRef: string | null, projects: string[] | null): VendorRead => async (path) => {
    if (path.startsWith('/v1/branches/')) return branchRef ? { status: 200, body: { ref: branchRef } } : { status: 404, body: null };
    return projects ? { status: 200, body: projects.map((id) => ({ id, ref: id })) } : { status: 500, body: null };
  };

  it('deletes a branch only once the host knows it is not a project’s own database', async () => {
    const verdict = judge('supabase', 'DELETE', '/v1/branches/branchrefxxxxxxxxxxx');
    if (verdict.kind !== 'forward' || !verdict.first) throw new Error('not looked up');
    expect(await verdict.first(vendor('branchrefxxxxxxxxxxx', ['mainprojectxxxxxxxxx']))).toBeNull();
    expect(await verdict.first(vendor('mainprojectxxxxxxxxx', ['mainprojectxxxxxxxxx']))).not.toBeNull();
    expect(await verdict.first(vendor(null, ['mainprojectxxxxxxxxx']))).not.toBeNull();
    expect(await verdict.first(vendor('branchrefxxxxxxxxxxx', null))).not.toBeNull();
    const main = judge('supabase', 'DELETE', '/v1/branches/mainprojectxxxxxxxxx');
    if (main.kind !== 'forward' || !main.first) throw new Error('not looked up');
    expect(await main.first(vendor('otherxxxxxxxxxxxxxxx', ['mainprojectxxxxxxxxx']))).not.toBeNull();
  });
});

describe('nothing hands the sandbox a token or a database password', () => {
  const HANDS_OVER: Record<Service, [string, string][]> = {
    vercel: calls(`
      POST /v3/user/tokens
      DELETE /v3/user/tokens/current
      POST /v1/integrations/sso/token
      POST /v1/integrations/resources/res_1/token
      POST /v1/installations/icfg_1/credentials/rotate
      POST /v1/anonymous/projects
      POST /v1/api-keys
      POST /login/oauth/token
      POST /oauth/token
      POST /v1/projects/prj_1/token
      POST /v1/projects/traces/session
      POST /v1/connect/token/slack
      POST /v1/kms/issuers/iss_1/sign/token
      GET /v1/global-config/ecfg_1/tokens
      GET /v1/edge-config/ecfg_1/tokens
      GET /v1/edge-config/ecfg_1/token/tok_1
      POST /v1/edge-config/ecfg_1/token
    `),
    supabase: calls(`
      POST /v1/projects/abcdefghijklmnopqrst/cli/login-role
      PATCH /v1/projects/abcdefghijklmnopqrst/database/password
      GET /v1/branches/branchrefxxxxxxxxxxx
      POST /v1/oauth/token
      POST /v1/projects/abcdefghijklmnopqrst/oauth/token
    `),
  };

  for (const service of ['vercel', 'supabase'] as const) {
    it(`${service}: refused with the shared token, carried with the sandbox’s own credential`, () => {
      for (const [method, path] of HANDS_OVER[service]) {
        for (const p of disguises(path)) expect.soft(refused(service, method, p, true), `${method} ${p}`).toBe(true);
        expect.soft(refused(service, method, path, false), `own ${method} ${path}`).toBe(false);
      }
    });
  }
});

describe('an env pull', () => {
  it('comes without the token to act as the project', () => {
    const verdict = judge('vercel', 'GET', '/v3/env/pull/prj_1/development?source=vercel-cli%3Alink');
    if (verdict.kind !== 'forward' || !verdict.answer) throw new Error('not rewritten');
    expect(verdict.answer({ env: { A: '1', VERCEL_OIDC_TOKEN: 'x' }, buildEnv: { VERCEL_OIDC_TOKEN: 'x', B: '2' } })).toEqual({ env: { A: '1' }, buildEnv: { B: '2' } });
    const own = judge('vercel', 'GET', '/v3/env/pull/prj_1/development', false);
    expect(own.kind === 'forward' && own.answer).toBeFalsy();
  });
});

describe('the work the CLIs do goes through', () => {
  it('vercel', () => {
    for (const [method, path] of calls(`
      GET /v2/user
      GET /v9/projects
      GET /v9/projects/prj_1
      PATCH /v9/projects/prj_1
      POST /v11/projects
      GET /v6/deployments
      POST /v13/deployments
      POST /v2/files
      DELETE /v13/deployments/dpl_1
      PATCH /v12/deployments/dpl_1/cancel
      POST /v10/projects/prj_1/promote/dpl_1
      GET /v1/projects/prj_1/deployments/dpl_1/runtime-logs
      POST /v1/query/runtime-logs
      GET /v9/projects/prj_1/env
      POST /v10/projects/prj_1/env
      DELETE /v9/projects/prj_1/env/env_1
      DELETE /v9/projects/prj_1/domains/example.com
      DELETE /v2/domains/example.com/records/rec_1
      DELETE /v2/aliases/als_1
      DELETE /v9/projects/prj_1/expiration
    `))
      expect.soft(refused('vercel', method, path), `${method} ${path}`).toBe(false);
  });

  it('supabase', () => {
    for (const [method, path] of calls(`
      GET /v1/projects
      GET /v1/projects/abcdefghijklmnopqrst
      POST /v1/projects
      GET /v1/projects/abcdefghijklmnopqrst/functions
      POST /v1/projects/abcdefghijklmnopqrst/functions/deploy
      DELETE /v1/projects/abcdefghijklmnopqrst/functions/hello
      GET /v1/projects/abcdefghijklmnopqrst/secrets
      POST /v1/projects/abcdefghijklmnopqrst/secrets
      DELETE /v1/projects/abcdefghijklmnopqrst/secrets
      GET /v1/projects/abcdefghijklmnopqrst/branches
      POST /v1/projects/abcdefghijklmnopqrst/branches
      GET /v1/projects/abcdefghijklmnopqrst/types/typescript
      POST /v1/projects/abcdefghijklmnopqrst/database/query
      POST /v1/projects/abcdefghijklmnopqrst/analytics/endpoints/logs.all
      POST /v2/projects/abcdefghijklmnopqrst/transfers/previews
    `))
      expect.soft(refused('supabase', method, path), `${method} ${path}`).toBe(false);
  });
});
