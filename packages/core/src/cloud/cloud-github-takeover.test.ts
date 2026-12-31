import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startGithubEnv, type GithubEnv } from './testing/github-env.js';
import { askOf, present, signAnswer } from './testing/mcp-env.js';

/**
 * GitHub from a workspace the cloud took over from a silent Mac
 * (docs/system/self-hosted-cloud.md §25.3): real git and real HTTPS through the
 * egress proxy and 8791, with `takenOver` set on the machine row.
 */

let env: GithubEnv | undefined;
afterEach(async () => {
  await env?.close();
  env = undefined;
});

async function setup() {
  env = await startGithubEnv({ askMs: 3000 });
  const m = await env.machine();
  const launch = await m.launch();
  const takeOver = (takenOver = true) => void env!.stack.host.machines.update(m.workspaceId, { takenOver });
  const call = (method: string, path: string, body?: unknown) => m.request(method, path, { token: launch.token, body });
  const gql = (query: string, variables: Record<string, unknown> = {}) => call('POST', '/graphql', { query, variables });
  const co = join(env.dir, 'co');
  expect(await m.run(launch.env, env.dir, 'git', 'clone', '-q', 'https://github.com/owner/repo.git', 'co')).toMatchObject({ code: 0 });
  const sh = (script: string) => m.run(launch.env, co, 'sh', '-c', script);
  const sha = (branch: string) => env!.fake.sha('owner/repo', branch);
  return { env, m, launch, takeOver, call, gql, sh, sha };
}

const WAITS = 'waits for your Mac';

describe('a taken-over workspace’s git pushes', () => {
  it('may create branches and move them forward, and nothing else', async () => {
    const { env, takeOver, sh, sha } = await setup();
    takeOver();
    const big = 'i=0; while [ $i -lt 500 ]; do echo "line $i of a file that changes a little"; i=$((i+1)); done';

    // A new branch, then a normal push onto it (the files are sent as deltas of what GitHub has).
    expect(await sh(`git checkout -qb feature && (${big}) > f && git add f && git commit -qm one && git push -q origin feature`)).toMatchObject({ code: 0 });
    expect(await sh('echo more >> f && git commit -qam two && echo again >> f && git commit -qam three && git push -q origin feature')).toMatchObject({ code: 0 });
    expect(await sh('git rev-parse HEAD')).toMatchObject({ out: `${sha('feature')}\n` });

    // A merge commit: main moved on GitHub meanwhile.
    env.fake.commit('owner/repo', 'main');
    expect(await sh('git fetch -q origin && git merge -q --no-ff -m merge origin/main && git push -q origin feature')).toMatchObject({ code: 0 });

    // A commit GitHub already has: nothing to send, so GitHub is asked whether it comes after.
    const ahead = env.fake.commit('owner/repo', 'elsewhere', 'feature');
    expect(await sh('git fetch -q origin && git push -q origin origin/elsewhere:feature')).toMatchObject({ code: 0 });
    expect(sha('feature')).toBe(ahead);
    expect(env.fake.requests.some((r) => r.path.includes('/compare/'))).toBe(true);

    const tip = sha('feature');
    for (const [script, said] of [
      ['git checkout -q -B feature origin/elsewhere && git commit -q --amend --allow-empty -m again && git push --force origin feature', 'forced push of refs/heads/feature'],
      ['git checkout -q -B r HEAD~1 && git commit -q --allow-empty -m other && git push --force origin r:feature', 'forced push of refs/heads/feature'],
      ['git push --force origin HEAD~2:feature', 'forced push of refs/heads/feature'],
      ['git push origin :feature', 'deleting refs/heads/feature'],
      ['git tag v1 && git push origin v1', 'pushing a tag'],
      ['git push origin HEAD:main', 'default branch'],
    ] as const) {
      const out = await sh(script);
      expect(out.code, script).not.toBe(0);
      expect(out.out, script).toContain(said);
      expect(sha('feature'), script).toBe(tip);
    }
    // One forced ref refuses the whole push.
    const both = await sh('git push --force origin HEAD:fresh HEAD~2:feature');
    expect(both.code).not.toBe(0);
    expect(sha('fresh')).toBeNull();
    expect(env.refusals().filter((r) => r.includes(WAITS)).length).toBeGreaterThanOrEqual(4);

    // Handed back: the branch is the agent's to rewrite again.
    takeOver(false);
    expect(await sh('git push -q --force origin HEAD~2:feature')).toMatchObject({ code: 0 });
  }, 120_000);
});

describe('a prompt automation’s workspace', () => {
  it('is held on GitHub as a taken-over one is', async () => {
    const { env, m, call, sh, sha } = await setup();
    const pr = env.fake.openPr({ head: 'armed' });
    env.stack.host.machines.update(m.workspaceId, { promptAutomation: { id: 'p1', macPath: null, sealed: false } });
    const merge = await call('PUT', `/repos/owner/repo/pulls/${pr.number}/merge`, { sha: sha('armed') });
    expect(merge.status).toBe(403);
    expect(merge.body.message).toContain(WAITS);
    const tip = sha('main');
    const push = await sh('git commit -q --allow-empty -m x && git push origin HEAD:main');
    expect(push.code).not.toBe(0);
    expect(push.out).toContain('default branch');
    expect(sha('main')).toBe(tip);
    expect(env.fake.merges).toEqual([]);
  }, 120_000);
});

describe('a taken-over workspace’s API calls', () => {
  it('reads and opens pull requests; every other write waits for the Mac', async () => {
    const { env, takeOver, call, gql, sha } = await setup();
    const pr = env.fake.openPr({ head: 'armed' });
    takeOver();
    const asked = env.fake.requests.length;

    expect((await call('GET', '/repos/owner/repo')).status).toBe(200);
    expect((await gql('query { viewer { login } }')).status).toBe(200);
    expect((await call('POST', '/repos/owner/repo/pulls', { head: 'armed', base: 'main', title: 't', body: 'b', draft: true })).status).toBe(201);
    const create = 'mutation PullRequestCreate($input: CreatePullRequestInput!) { createPullRequest(input: $input) { pullRequest { id url } } }';
    expect((await gql(create, { input: { repositoryId: 'R', baseRefName: 'main', headRefName: 'armed', title: 't' } })).status).toBe(200);
    const sent = env.fake.requests.length;
    expect(sent).toBeGreaterThan(asked);

    const merge = `/repos/owner/repo/pulls/${pr.number}/merge`;
    const rest: [string, string, unknown?][] = [
      ['PUT', merge, { sha: sha('armed') }],
      ['PATCH', `/repos/owner/repo/pulls/${pr.number}`, { state: 'closed' }],
      ['POST', `/repos/owner/repo/pulls/${pr.number}/reviews`, { event: 'COMMENT', body: 'x' }],
      ['POST', `/repos/owner/repo/pulls/${pr.number}/requested_reviewers`, { reviewers: ['someone'] }],
      ['POST', `/repos/owner/repo/issues/${pr.number}/comments`, { body: 'x' }],
      ['POST', '/repos/owner/repo/issues', { title: 'x' }],
      ['POST', '/repos/owner/repo/pulls', { issue: 3, head: 'armed', base: 'main' }],
      ['POST', '/repos/owner/repo/releases', { tag_name: 'v1' }],
      ['POST', '/repos/owner/repo/actions/workflows/1/dispatches', { ref: 'main' }],
      ['POST', '/repos/owner/repo/deployments', { ref: 'main' }],
      ['POST', '/repos/owner/repo/git/refs', { ref: 'refs/heads/new', sha: sha('main') }],
      ['PATCH', '/repos/owner/repo/git/refs/heads/armed', { sha: sha('main'), force: true }],
      ['DELETE', '/repos/owner/repo/git/refs/heads/armed'],
      ['PUT', '/repos/owner/repo/contents/f', { branch: 'armed', message: 'm', content: 'eA==' }],
      ['POST', '/repos/owner/other/pulls', { head: 'x', base: 'main', title: 't' }],
    ];
    for (const [method, path, body] of rest) {
      const out = await call(method, path, body);
      expect(out.status, `${method} ${path}`).toBe(403);
      expect(out.body.message, `${method} ${path}`).toContain(WAITS);
    }
    for (const mutation of [
      'mutation { addComment(input: { subjectId: "PR_1", body: "x" }) { clientMutationId } }',
      'mutation { closePullRequest(input: { pullRequestId: "PR_1" }) { clientMutationId } }',
      'mutation { updatePullRequest(input: { pullRequestId: "PR_1", state: CLOSED }) { clientMutationId } }',
      'mutation { createIssue(input: { repositoryId: "R", title: "x" }) { clientMutationId } }',
      'mutation { requestReviews(input: { pullRequestId: "PR_1", userIds: [] }) { clientMutationId } }',
      `mutation { mergePullRequest(input: { pullRequestId: "PR_${pr.number}", expectedHeadOid: "${sha('armed')}" }) { clientMutationId } }`,
      'mutation { createPullRequest(input: { repositoryId: "R", baseRefName: "main", headRefName: "a", title: "t" }) { clientMutationId } addComment(input: { subjectId: "PR_1", body: "x" }) { clientMutationId } }',
      'mutation { ...M } fragment M on Mutation { closeIssue(input: { issueId: "I" }) { clientMutationId } }',
    ]) {
      const out = await gql(mutation);
      expect(out.status, mutation).toBe(403);
      expect(out.body.message, mutation).toContain(WAITS);
    }
    // Nothing of those reached GitHub, and no merge card was raised.
    expect(env.fake.requests.slice(sent).filter((r) => r.method !== 'GET' && !r.path.startsWith('/app/'))).toEqual([]);
    expect(env.fake.merges).toEqual([]);
    expect(env.audits('merge-ask')).toEqual([]);
  }, 60_000);

  it('does not send a merge approved as the cloud takes over', async () => {
    const { env, takeOver, call, sha } = await setup();
    const pr = env.fake.openPr({ head: 'armed' });
    env.hooks.beforeForward = async () => takeOver();
    const asked = call('PUT', `/repos/owner/repo/pulls/${pr.number}/merge`, { sha: sha('armed') });
    const card = await env.mergeCard(pr.number);
    expect(await present(env.phone, signAnswer(env.stack, env.phone.device.secretKey, askOf(card), 'allow'))).toMatchObject({ state: 'applied' });
    expect(await asked).toMatchObject({ status: 403, body: { message: expect.stringContaining(WAITS) } });
    expect(env.fake.merges).toEqual([]);
  }, 60_000);

  it('takes an LFS download or upload, but no lock', async () => {
    const { takeOver, m, launch } = await setup();
    takeOver();
    const basic = `Basic ${Buffer.from(`x-access-token:${launch.token}`).toString('base64')}`;
    const lfs = (path: string, body: unknown) => m.request('POST', `/owner/repo.git/info/lfs/${path}`, { host: 'github.com', body, headers: { authorization: basic } });
    // Sent on (the fake has no LFS, so GitHub's own "not found").
    for (const operation of ['download', 'upload']) expect((await lfs('objects/batch', { operation, objects: [] })).text).not.toContain(WAITS);
    expect((await lfs('locks/verify', {})).text).not.toContain(WAITS);
    for (const [path, body] of [['objects/batch', { operation: 'delete' }], ['locks', { path: 'f' }], ['locks/1/unlock', { force: true }]] as const) {
      const out = await lfs(path, body);
      expect(out.status, path).toBe(403);
      expect(out.text, path).toContain(WAITS);
    }
  }, 60_000);
});
