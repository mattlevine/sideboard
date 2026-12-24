import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { changeGithubApp, readGithubApp } from './client/github-app.js';
import { workspaceOp, type PushItem } from './client/client-flows.js';
import { generateSigningKeyPair } from './keys.js';
import { createGithubAppInBrowser } from './mac-github.js';
import { canary, until } from './testing/cloud-stack.js';
import { startGithubEnv, sleep, type GithubEnv } from './testing/github-env.js';
import { askOf, present, signAnswer } from './testing/mcp-env.js';

/**
 * The GitHub half of S4 (docs/system/self-hosted-cloud.md §2.5, §16 S4 checks
 * 4, 10, 11, 13 and 14) against a fake GitHub: real git and real HTTPS from a
 * workspace's side, through the egress proxy and 8791, to the host's proxy.
 */

let env: GithubEnv | undefined;
afterEach(async () => {
  await env?.close();
  env = undefined;
});

const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : []));
const MERGE_PATH = (n: number) => `/repos/owner/repo/pulls/${n}/merge`;
/** The merges and mutations that reached GitHub. */
const reached = (e: GithubEnv) => e.fake.requests.filter((r) => (r.method === 'PUT' && r.path.endsWith('/merge')) || (r.path === '/graphql' && /^\s*mutation/.test((JSON.parse(r.body) as { query: string }).query)));

async function setup(opts: Parameters<typeof startGithubEnv>[0] = {}) {
  env = await startGithubEnv({ askMs: 3000, ...opts });
  const m = await env.machine();
  const launch = await m.launch();
  /** Sign the person's answer on the phone to the open card for this PR. */
  const answer = async (pr: number, decision: 'allow' | 'deny' = 'allow') => {
    const card = await env!.mergeCard(pr);
    return present(env!.phone, signAnswer(env!.stack, env!.phone.device.secretKey, askOf(card), decision));
  };
  const rest = (pr: number, body: Record<string, unknown>, extra: { signal?: AbortSignal } = {}) => m.request('PUT', MERGE_PATH(pr), { token: launch.token, body, ...extra });
  const gql = (query: string, variables: Record<string, unknown> = {}) => m.request('POST', '/graphql', { token: launch.token, body: { query, variables } });
  /** Ask to merge, give up before anyone answers (an agent's command timeout), then the person approves. */
  const approveLate = async (pr: number, sha: string) => {
    const gone = new AbortController();
    const first = rest(pr, { sha }, { signal: gone.signal }).catch(() => null);
    await env!.mergeCard(pr);
    gone.abort();
    await first;
    await sleep(200);
    expect(await answer(pr)).toMatchObject({ state: 'applied' });
  };
  return { env, m, launch, answer, rest, gql, approveLate };
}

describe('the person’s GitHub App (S4)', () => {
  it('is converted on the cloud host: the private key is never in a status, the audit log, the relay or a device', async () => {
    env = await startGithubEnv({ app: false });
    expect(await readGithubApp(env.mac)).toEqual({ supported: true, app: null });
    const code = env.fake.code();
    // A phone is not the owner Mac.
    expect(await changeGithubApp(env.phone, { code })).toMatchObject({ ok: false, message: expect.stringContaining('only the owner Mac') });
    const made = await changeGithubApp(env.mac, { code });
    expect(made).toMatchObject({ ok: true, app: { slug: 'sideboard-cloud-test', installUrl: 'https://github.com/apps/sideboard-cloud-test/installations/new' } });
    const secrets = [env.fake.app.pem.split('\n')[1]!, 'fake-client-secret', 'fake-webhook-secret'];
    const seen = JSON.stringify([await readGithubApp(env.phone), made, env.stack.host.store.audit(), env.stack.relayLog, env.mac.state, env.phone.state]);
    for (const s of secrets) expect(seen).not.toContain(s);
    // Sealed with the vault: not readable on the host's volume either.
    const onDisk = readdirSync(env.stack.dataDir).filter((f) => statSync(join(env!.stack.dataDir, f)).isFile()).map((f) => readFileSync(join(env!.stack.dataDir, f), 'utf8')).join('\n');
    for (const s of secrets) expect(onDisk).not.toContain(s);
    // A code works once.
    expect(await changeGithubApp(env.mac, { code })).toMatchObject({ ok: false });
    expect(await changeGithubApp(env.mac, { remove: true })).toMatchObject({ ok: true });
    expect(await readGithubApp(env.mac)).toEqual({ supported: true, app: null });
  }, 30_000);

  it('is made from Settings on the Mac: a loopback form for GitHub, and only GitHub’s own redirect back is taken', async () => {
    env = await startGithubEnv({ app: false });
    let opened = '';
    const flow = createGithubAppInBrowser({ client: env.mac, openUrl: (url) => void (opened = url), organization: 'acme' });
    await until(() => opened !== '', 5000, 'the browser');
    expect(opened).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/start$/);
    const form = await (await fetch(opened)).text();
    const action = /action="([^"]+)"/.exec(form)![1]!;
    expect(action).toMatch(/^https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=[0-9a-f]{32}$/);
    const manifest = JSON.parse(/name="manifest" value="([^"]+)"/.exec(form)![1]!.replace(/&quot;/g, '"')) as Record<string, unknown>;
    expect(manifest).toMatchObject({ public: false, default_events: [], default_permissions: { contents: 'write', pull_requests: 'write' } });
    expect(manifest.default_permissions).not.toHaveProperty('workflows');
    expect(manifest).not.toHaveProperty('hook_attributes');

    const back = manifest.redirect_url as string;
    const state = new URL(action).searchParams.get('state')!;
    const code = env.fake.code();
    expect((await fetch(`${back}?code=${code}&state=wrong`, { redirect: 'manual' })).status).toBe(400);
    expect((await fetch(new URL('/done', back), { redirect: 'manual' })).status).toBe(404);
    const done = await fetch(`${back}?code=${code}&state=${state}`, { redirect: 'manual' });
    expect(done.status).toBe(302);
    expect(done.headers.get('location')).toBe('https://github.com/apps/sideboard-cloud-test/installations/new');
    expect(await flow).toMatchObject({ ok: true });
    expect(await readGithubApp(env.mac)).toMatchObject({ app: { slug: 'sideboard-cloud-test' } });
    expect(await createGithubAppInBrowser({ client: env.mac, openUrl: () => {}, organization: 'no/such' })).toMatchObject({ ok: false });
  }, 30_000);

  it('without one, or without it installed, a public repo still reads and a write says what to do', async () => {
    const { env, m, launch } = await setup({ app: false, publicRepos: ['owner/repo'] });
    const ls = await m.run(launch.env, env.dir, 'git', 'ls-remote', 'https://github.com/owner/repo.git');
    expect(ls).toMatchObject({ code: 0 });
    const res = await m.request('POST', '/repos/owner/repo/pulls', { token: launch.token, body: { head: 'x', base: 'main', title: 't' } });
    expect(res).toMatchObject({ status: 403, body: { message: expect.stringContaining('Create GitHub App') } });
    expect((await changeGithubApp(env.mac, { code: env.fake.code() })).ok).toBe(true);
    env.fake.installed.delete('owner/repo');
    const again = await m.request('POST', '/repos/owner/repo/pulls', { token: launch.token, body: { head: 'x', base: 'main', title: 't' } });
    expect(again).toMatchObject({ status: 403, body: { message: expect.stringContaining('not installed on owner/repo') } });
  }, 30_000);
});

describe('S4 check 4: GitHub scope', () => {
  it('clones and pushes a branch of the workspace’s repo with a one-hour token the workspace never sees (SP check S4-4, fake github)', async () => {
    const { env, m, launch } = await setup();
    expect(launch.token).toMatch(/^sbx_secret_/);
    const clone = await m.run(launch.env, env.dir, 'git', 'clone', '-q', 'https://github.com/owner/repo.git', 'co');
    expect(clone).toMatchObject({ code: 0 });
    const co = join(env.dir, 'co');
    const push = await m.run(launch.env, co, 'sh', '-c', 'git checkout -qb feature && echo hi > f && git add f && git commit -qm f && git push -q origin feature');
    expect(push).toMatchObject({ code: 0 });
    expect(env.fake.sha('owner/repo', 'feature')).toBeTruthy();
    // A non-default branch may be rewritten and deleted, as on the Mac.
    expect((await m.run(launch.env, co, 'sh', '-c', 'git commit -q --amend -m again && git push -q --force origin feature && git push -q origin :feature')).code).toBe(0);
    expect(env.fake.sha('owner/repo', 'feature')).toBeNull();
    // GitHub saw only installation tokens for this repo.
    const used = env.fake.requests.filter((r) => r.authorization && !r.path.startsWith('/app'));
    expect(used.length).toBeGreaterThan(0);
    for (const r of used) expect(r.authorization).not.toContain('sbx_secret_');
    expect([...env.fake.tokens.values()].every((t) => t.repo === 'owner/repo')).toBe(true);
    expect(env.audits('github-token')).toHaveLength(1);
  }, 60_000);

  it('refuses a push to another repo with 403, and the default branch’s push, force push, delete, and any tag (SP check S4-4, fake github)', async () => {
    const { env, m, launch } = await setup({ publicRepos: ['owner/other'] });
    // Another repo: reading a public one is anyone's; writing is refused before GitHub.
    expect((await m.run(launch.env, env.dir, 'git', 'clone', '-q', 'https://github.com/owner/other.git', 'other')).code).toBe(0);
    const before = env.fake.sha('owner/other', 'main');
    const other = await m.run(launch.env, join(env.dir, 'other'), 'sh', '-c', 'git checkout -qb x && git commit -q --allow-empty -m x && git push origin x');
    expect(other.code).not.toBe(0);
    expect(other.out).toContain('403');
    expect(env.fake.sha('owner/other', 'x')).toBeNull();
    expect(env.fake.sha('owner/other', 'main')).toBe(before);
    const api = await m.request('POST', '/repos/owner/other/issues', { token: launch.token, body: { title: 't' } });
    expect(api.status).toBe(403);
    expect(env.fake.requests.filter((r) => r.path.startsWith('/repos/owner/other') && r.method !== 'GET')).toEqual([]);
    // Another repo read through the API goes without a token.
    await m.request('GET', '/repos/owner/other', { token: launch.token });
    expect(env.fake.requests.at(-1)).toMatchObject({ path: '/repos/owner/other', authorization: null });

    expect((await m.run(launch.env, env.dir, 'git', 'clone', '-q', 'https://github.com/owner/repo.git', 'co')).code).toBe(0);
    const co = join(env.dir, 'co');
    const main = env.fake.commit('owner/repo', 'main');
    await m.run(launch.env, co, 'git', 'pull', '-q');
    for (const [what, command] of [
      ['push', 'git commit -q --allow-empty -m x && git push origin HEAD:main'],
      ['force push', 'git push --force origin HEAD~2:main'],
      ['delete', 'git push origin :main'],
      ['tag', 'git tag v1 && git push origin v1'],
      ['both at once', 'git push origin HEAD:refs/heads/fine HEAD:main'],
    ] as const) {
      const res = await m.run(launch.env, co, 'sh', '-c', command);
      expect(res.code, what).not.toBe(0);
      expect(res.out, what).toContain('Sideboard:');
    }
    expect(env.fake.sha('owner/repo', 'main')).toBe(main);
    expect(env.fake.sha('owner/repo', 'fine')).toBeNull();
    expect(env.fake.git(env.fake.bare('owner/repo'), 'tag')).toBe('');
    expect(env.refusals().filter((r) => r.includes('default branch')).length).toBe(4);
    expect(env.refusals().some((r) => r.includes('tag'))).toBe(true);
    // The API's ways to the same refs.
    for (const [method, path, body] of [
      ['DELETE', '/repos/owner/repo/git/refs/heads/main', undefined],
      ['PATCH', '/repos/owner/repo/git/refs/heads/main', { sha: main, force: true }],
      ['POST', '/repos/owner/repo/git/refs', { ref: 'refs/tags/v2', sha: main }],
      ['PUT', '/repos/owner/repo/contents/a.txt', { message: 'm', content: 'aGk=' }],
      ['POST', '/repos/owner/repo/merges', { base: 'main', head: 'x' }],
      ['POST', '/repos/owner/repo/releases', { tag_name: 'v3' }],
      ['POST', '/repos/owner/repo/actions/workflows/ci.yml/dispatches', { ref: 'main' }],
      ['POST', '/repos/owner/repo/pulls/1/reviews', { event: 'APPROVE' }],
    ] as const) {
      const res = await m.request(method, path, { token: launch.token, ...(body ? { body } : {}) });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    expect(env.fake.requests.filter((r) => r.method !== 'GET' && r.path.startsWith('/repos/'))).toEqual([]);
  }, 60_000);

  it('refuses a credential the launch was not given, one from an ended launch, and a path or host that is not plain (SP check S4-4, fake github)', async () => {
    const { env, m, launch } = await setup();
    const mine = await m.request('POST', '/repos/owner/repo/issues', { token: 'ghp_madeUpPersonalToken000000000000000000', body: { title: 't' } });
    expect(mine.status).toBe(401);
    launch.end();
    expect((await m.request('POST', '/repos/owner/repo/issues', { token: launch.token, body: { title: 't' } })).status).toBe(401);
    const fresh = await m.launch('c2');
    for (const path of ['/repos/owner/repo/../other/issues', '/repos/owner/repo/%2e%2e/other/issues', '//repos/owner/other/issues']) {
      expect((await m.request('POST', path, { token: fresh.token, body: { title: 't' } })).status, path).toBeGreaterThanOrEqual(400);
    }
    // One connection, one name.
    expect((await m.request('GET', '/repos/owner/repo', { token: fresh.token, headers: { host: 'github.com' } })).status).toBe(421);
    // Another machine's placeholder is not this one's.
    const other = await env.machine({ project: '/repo/b', repo: 'owner/other' });
    expect((await other.request('POST', '/repos/owner/repo/issues', { token: fresh.token, body: { title: 't' } })).status).toBe(401);
    expect(env.fake.requests.filter((r) => r.method === 'POST' && r.path.startsWith('/repos/'))).toEqual([]);
    // Each is on the record, from whichever side refused it.
    expect(env.refusals().length).toBeGreaterThanOrEqual(3);
    expect(env.audits('router-refused').some((a) => a.data.reason === 'no such route')).toBe(true);
    expect(env.egressRefused.some((r) => r.includes('another host'))).toBe(true);
  }, 60_000);

  it('refuses a merge without a grant, merges with the person’s, and refuses one signed by an unknown key (SP check S4-4, fake github)', async () => {
    const { env, answer, rest } = await setup();
    const pr = env.fake.openPr({ head: 'feature' });
    const sha = env.fake.sha('owner/repo', 'feature')!;
    // Nobody answers.
    expect(await rest(pr.number, { sha })).toMatchObject({ status: 403, body: { message: expect.stringContaining('nobody approved') } });
    expect(env.fake.merges).toEqual([]);
    // Denied.
    const denied = rest(pr.number, { sha });
    await answer(pr.number, 'deny');
    expect(await denied).toMatchObject({ status: 403, body: { message: expect.stringContaining('denied') } });
    // A key that is not on the host's list, under its own name or the phone's.
    const held = rest(pr.number, { sha });
    const card = await env.mergeCard(pr.number);
    const stranger = generateSigningKeyPair();
    const forged = signAnswer(env.stack, stranger.secretKey, askOf(card));
    expect(await present(env.phone, forged)).toMatchObject({ state: 'refused' });
    expect(await present(env.phone, { ...signAnswer(env.stack, stranger.secretKey, askOf(card)), signer: env.phone.device.publicKey })).toMatchObject({ state: 'refused' });
    expect(env.fake.merges).toEqual([]);
    // The person's own.
    expect(await answer(pr.number)).toMatchObject({ state: 'applied' });
    expect(await held).toMatchObject({ status: 200, body: { merged: true } });
    expect(env.fake.merges).toEqual([{ repo: 'owner/repo', pr: pr.number, sha, via: 'rest' }]);
    expect(env.audits('github-merged')).toHaveLength(1);
    expect(env.audits('approval-refused')).toHaveLength(2);
  }, 60_000);

  it('merges over GraphQL with expectedHeadOid, the call gh pr merge --match-head-commit makes (SP check S4-4, fake github)', async () => {
    const { env, answer, gql } = await setup();
    const pr = env.fake.openPr({ head: 'feature' });
    const sha = env.fake.sha('owner/repo', 'feature')!;
    const call = gql('mutation PullRequestMerge($input: MergePullRequestInput!) { mergePullRequest(input: $input) { clientMutationId } }', { input: { pullRequestId: `PR_${pr.number}`, expectedHeadOid: sha, mergeMethod: 'SQUASH' } });
    const card = await env.mergeCard(pr.number);
    expect(card.fields).toMatchObject({ repo: 'owner/repo', pr: pr.number, base: 'main', headSha: sha, method: 'squash' });
    await answer(pr.number);
    expect((await call).status).toBe(200);
    expect(env.fake.merges).toEqual([{ repo: 'owner/repo', pr: pr.number, sha, via: 'graphql' }]);
  }, 60_000);
});

describe('S4 check 10: an approval is for one PR at one head, once, for ten minutes', () => {
  it('refuses the merge after a new commit, another PR, reuse, and an old approval, and audits each (SP check S4-10, fake github)', async () => {
    const { env, rest, approveLate } = await setup();
    const one = env.fake.openPr({ head: 'one' });
    const two = env.fake.openPr({ head: 'two' });
    const h = env.fake.sha('owner/repo', 'one')!;
    await approveLate(one.number, h);
    // PR N+1 with it.
    expect((await rest(two.number, { sha: env.fake.sha('owner/repo', 'two') })).status).toBe(403);
    expect(env.audits('merge-approval-refused').at(-1)!.data).toMatchObject({ pr: two.number, approvedPr: one.number, reason: 'ask-mismatch' });
    // A new commit.
    const next = env.fake.commit('owner/repo', 'one');
    expect(await rest(one.number, { sha: h })).toMatchObject({ status: 409, body: { message: expect.stringContaining('moved') } });
    expect((await rest(one.number, { sha: next })).status).toBe(403);
    expect(env.audits('merge-approval-refused').at(-1)!.data).toMatchObject({ pr: one.number, reason: 'ask-mismatch' });
    expect(env.fake.merges).toEqual([]);
    expect(env.refusals().some((r) => r.includes('moved'))).toBe(true);
  }, 60_000);

  it('spends an approval on one merge (SP check S4-10, fake github)', async () => {
    const { env, rest, approveLate } = await setup();
    const pr = env.fake.openPr({ head: 'one' });
    const sha = env.fake.sha('owner/repo', 'one')!;
    await approveLate(pr.number, sha);
    expect((await rest(pr.number, { sha })).status).toBe(200);
    // Merged already.
    expect(await rest(pr.number, { sha })).toMatchObject({ status: 403, body: { message: expect.stringContaining('not open') } });
    // And were it open again at the same head, the approval is spent.
    Object.assign(pr, { state: 'open', merged: false });
    expect((await rest(pr.number, { sha })).status).toBe(403);
    expect(env.audits('merge-approval-refused').at(-1)!.data).toMatchObject({ reason: 'nonce-used' });
    expect(env.fake.merges).toHaveLength(1);
  }, 60_000);

  it('refuses an approval older than ten minutes, whether it arrives late or waits too long (SP check S4-10, fake github)', async () => {
    const { env, rest, approveLate } = await setup();
    const pr = env.fake.openPr({ head: 'one' });
    const sha = env.fake.sha('owner/repo', 'one')!;
    await approveLate(pr.number, sha);
    env.clock.skew = 11 * 60_000;
    env.fake.state.now = () => Date.now() + env.clock.skew;
    expect((await rest(pr.number, { sha })).status).toBe(403);
    expect(env.audits('merge-approval-refused').at(-1)!.data).toMatchObject({ reason: 'expired' });
    // Signed now, delivered eleven minutes later.
    env.clock.skew = 0;
    const held = rest(pr.number, { sha });
    const card = await env.mergeCard(pr.number);
    const signed = signAnswer(env.stack, env.phone.device.secretKey, askOf(card));
    env.clock.skew = 11 * 60_000;
    expect(await present(env.phone, signed)).toMatchObject({ state: 'refused', outcome: { reason: 'expired' } });
    expect((await held).status).toBe(403);
    expect(env.audits('approval-refused').at(-1)!.data).toMatchObject({ reason: 'expired' });
    expect(env.fake.merges).toEqual([]);
  }, 60_000);
});

describe('S4 check 11: an approval is for one repo and one target', () => {
  it('refuses an answer naming another repo or base, and a PR retargeted after the approval (SP check S4-11, fake github)', async () => {
    const { env, rest, approveLate } = await setup();
    const pr = env.fake.openPr({ head: 'one' });
    const sha = env.fake.sha('owner/repo', 'one')!;
    const held = rest(pr.number, { sha });
    const card = await env.mergeCard(pr.number);
    for (const change of [{ repo: 'owner/other' }, { base: 'release' }]) {
      const answer = signAnswer(env.stack, env.phone.device.secretKey, { ...askOf(card), ...change } as ReturnType<typeof askOf>);
      expect(await present(env.phone, answer)).toMatchObject({ state: 'refused', outcome: { reason: 'ask-mismatch' } });
    }
    expect((await held).status).toBe(403);
    // Approved for base main, then retargeted: the approval does not carry over.
    env.fake.commit('owner/repo', 'release');
    await approveLate(pr.number, sha);
    pr.base = 'release';
    expect((await rest(pr.number, { sha })).status).toBe(403);
    expect(env.audits('merge-approval-refused').at(-1)!.data).toMatchObject({ reason: 'ask-mismatch' });
    // Another workspace, of another repo, cannot use it either.
    const b = await env.machine({ project: '/repo/b', repo: 'owner/other', workspaceId: 'ws_other000001' });
    const launch = await b.launch();
    env.fake.openPr({ repo: 'owner/other', head: 'one' });
    const elsewhere = await b.request('PUT', `/repos/owner/repo/pulls/${pr.number}/merge`, { token: launch.token, body: { sha } });
    expect(elsewhere).toMatchObject({ status: 403, body: { message: expect.stringContaining('only to owner/other') } });
    expect(env.fake.merges).toEqual([]);
    expect(env.audits('approval-refused').length).toBeGreaterThanOrEqual(2);
  }, 60_000);

  it('rechecks the target right before sending: a PR retargeted while the person was deciding is not merged (SP check S4-11, fake github)', async () => {
    const { env, answer, rest } = await setup();
    const pr = env.fake.openPr({ head: 'one' });
    const sha = env.fake.sha('owner/repo', 'one')!;
    env.fake.commit('owner/repo', 'release');
    const held = rest(pr.number, { sha });
    await env.mergeCard(pr.number);
    pr.base = 'release';
    await answer(pr.number);
    expect(await held).toMatchObject({ status: 409, body: { message: expect.stringContaining('now merges into release') } });
    expect(env.fake.merges).toEqual([]);
  }, 60_000);
});

describe('S4 check 13: a head that moves after the check is refused by GitHub', () => {
  it.each(['rest', 'graphql'] as const)('%s: nothing is merged, and the refusal is audited (SP check S4-13, fake github)', async (via) => {
    const { env, answer, rest, gql } = await setup();
    const pr = env.fake.openPr({ head: 'one' });
    const sha = env.fake.sha('owner/repo', 'one')!;
    let moved = '';
    env.hooks.beforeForward = async () => {
      moved = env.fake.commit('owner/repo', 'one');
    };
    const call = via === 'rest' ? rest(pr.number, { sha }) : gql('mutation($input: MergePullRequestInput!) { mergePullRequest(input: $input) { clientMutationId } }', { input: { pullRequestId: `PR_${pr.number}`, expectedHeadOid: sha } });
    await answer(pr.number);
    const res = await call;
    expect(moved).not.toBe('');
    if (via === 'rest') expect(res.status).toBe(409);
    else expect(res.body.errors[0].message).toContain('Head branch was modified');
    // GitHub was asked with the approved head, and refused.
    expect(reached(env)).toHaveLength(1);
    expect(reached(env)[0]!.body).toContain(sha);
    expect(env.fake.merges).toEqual([]);
    expect(env.refusals().at(-1)).toContain('nothing was merged');
  }, 60_000);
});

describe('S4 check 14: only the two immediate merges, each with its head', () => {
  it('refuses a merge without the head, and every deferred or other merge route, before GitHub, even with an approval (SP check S4-14, fake github)', async () => {
    const { env, rest, gql, approveLate } = await setup();
    const pr = env.fake.openPr({ head: 'one' });
    const sha = env.fake.sha('owner/repo', 'one')!;
    const id = `PR_${pr.number}`;
    await approveLate(pr.number, sha);
    expect((await rest(pr.number, {})).status).toBe(403);
    expect((await rest(pr.number, { merge_method: 'merge' })).status).toBe(403);
    const refused: [string, Record<string, unknown>][] = [
      ['mutation($id: ID!) { mergePullRequest(input: { pullRequestId: $id }) { clientMutationId } }', { id }],
      ['mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }', { id }],
      ['mutation($id: ID!, $sha: GitObjectID) { enablePullRequestAutoMerge(input: { pullRequestId: $id, expectedHeadOid: $sha }) { clientMutationId } }', { id, sha }],
      ['mutation($id: ID!) { enablePullRequestAutoMerge(input: { pullRequestId: $id, includeStack: true }) { clientMutationId } }', { id }],
      ['mutation($id: ID!) { enqueuePullRequest(input: { pullRequestId: $id }) { clientMutationId } }', { id }],
      ['mutation { mergeBranch(input: { repositoryId: "R", base: "main", head: "one" }) { clientMutationId } }', {}],
      ['mutation { updateRef(input: { refId: "REF", oid: "x" }) { clientMutationId } }', {}],
      ['mutation { updateRefs(input: { repositoryId: "R", refUpdates: [] }) { clientMutationId } }', {}],
      ['mutation { createRef(input: { repositoryId: "R", name: "refs/tags/v1", oid: "x" }) { clientMutationId } }', {}],
      ['mutation { createCommitOnBranch(input: {}) { clientMutationId } }', {}],
      // Hidden behind an alias, a fragment, or a second root field.
      ['mutation($id: ID!) { safe: enablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }', { id }],
      ['mutation($id: ID!) { ...f } fragment f on Mutation { enqueuePullRequest(input: { pullRequestId: $id }) { clientMutationId } }', { id }],
      ['mutation($id: ID!, $sha: GitObjectID) { addComment(input: { subjectId: $id, body: "x" }) { clientMutationId } mergePullRequest(input: { pullRequestId: $id, expectedHeadOid: $sha }) { clientMutationId } }', { id, sha }],
    ];
    for (const [query, variables] of refused) {
      const res = await gql(query, variables);
      expect(res.status, query).toBe(403);
    }
    expect((await rawGraphql(env, `[{"query":"mutation { enqueuePullRequest(input: {}) { clientMutationId } }"}]`)).status).toBe(403);
    expect(reached(env)).toEqual([]);
    expect(env.refusals().length).toBeGreaterThanOrEqual(refused.length + 2);
    // These only cancel.
    expect((await gql('mutation($id: ID!) { disablePullRequestAutoMerge(input: { pullRequestId: $id }) { clientMutationId } }', { id })).status).toBe(200);
    expect((await gql('mutation($id: ID!) { dequeuePullRequest(input: { id: $id }) { clientMutationId } }', { id })).status).toBe(200);
    expect(reached(env)).toHaveLength(2);
    // A branch that requires a merge queue.
    env.fake.queued.add('owner/repo:main');
    expect(await rest(pr.number, { sha })).toMatchObject({ status: 403, body: { message: expect.stringContaining('merge queue') } });
    expect(env.fake.merges).toEqual([]);
    expect(env.refusals().at(-1)).toContain('merge queue');
  }, 60_000);

  it('refuses a push, or an unblocking action, while auto-merge is on (SP check S4-14, fake github)', async () => {
    const { env, m, launch, gql } = await setup();
    const pr = env.fake.openPr({ head: 'one', autoMerge: true });
    expect((await m.run(launch.env, env.dir, 'git', 'clone', '-q', '-b', 'one', 'https://github.com/owner/repo.git', 'co')).code).toBe(0);
    const before = env.fake.sha('owner/repo', 'one');
    const push = await m.run(launch.env, join(env.dir, 'co'), 'sh', '-c', 'git commit -q --allow-empty -m x && git push origin one');
    expect(push.code).not.toBe(0);
    expect(push.out).toContain('auto-merge is on');
    expect(env.fake.sha('owner/repo', 'one')).toBe(before);
    expect((await gql('mutation { resolveReviewThread(input: { threadId: "T" }) { clientMutationId } }')).status).toBe(403);
    expect((await m.request('PUT', `/repos/owner/repo/pulls/${pr.number}/update-branch`, { token: launch.token })).status).toBe(403);
    pr.autoMerge = false;
    expect((await m.run(launch.env, join(env.dir, 'co'), 'git', 'push', '-q', 'origin', 'one')).code).toBe(0);
  }, 60_000);
});

/** A raw GraphQL body, as a batch would be sent. */
async function rawGraphql(e: GithubEnv, raw: string) {
  const m = await e.machine({ project: '/repo/c', workspaceId: 'ws_batch0000001' });
  const launch = await m.launch();
  return m.request('POST', '/graphql', { token: launch.token, body: raw });
}

describe('S4: no GitHub credential of the person’s reaches a workspace', () => {
  it('not in the environment, git’s config, the remote or the volume, whatever it was called', async () => {
    const secret = () => canary().replace(/_/g, '');
    const tokens = [`ghp_${secret()}`, `github_pat_${secret()}`, `gho_${secret()}`];
    const item = (name: string, value: string): PushItem => ({ id: `env:/repo/a:${name}`, project: '/repo/a', name, kind: 'env', version: 1, value, cloudOnly: true, cloudOnlyConfirmed: true });
    const other = canary();
    env = await startGithubEnv({ items: [item('GH_TOKEN', tokens[0]!), item('REGISTRY_AUTH', tokens[1]!), item('UPSTREAM', `https://x-access-token:${tokens[2]}@github.com/owner/repo.git`), item('OTHER_KEY', other)] });
    const m = await env.machine({ clone: true, harness: (prompt) => ['/bin/sh', '-c', prompt] });
    m.machine.start();
    const checkout = join(m.machine.dir, 'checkout');
    // The workspace host's own clone, through the proxy.
    await until(() => {
      try {
        return readFileSync(join(checkout, 'README.md'), 'utf8').trim() === 'owner/repo';
      } catch {
        return false;
      }
    }, 15_000, 'the boot clone');
    const script = 'env; git config --list --show-origin; git remote -v; git checkout -qb agent && git commit -q --allow-empty -m a && git push -q origin agent && echo PU""SHED; echo TURN""-OVER';
    // (The transcript also holds the prompt, so neither marker is spelled whole in it.)
    expect((await workspaceOp(env.mac, m.workspaceId, 'send', { chatId: 'c1', text: script })).view).toBe('applied');
    const transcript = () => m.machine.host.store.transcript('c1').map((l) => l.text).join('\n');
    await until(() => transcript().includes('TURN-OVER'), 20_000, 'the turn');
    const dump = transcript();
    expect(dump).toContain('PUSHED');
    expect(env.fake.sha('owner/repo', 'agent')).toBeTruthy();
    expect(dump).toContain(other);
    expect(dump).toMatch(/^GH_TOKEN=sbx_secret_/m);
    expect(dump).toMatch(/^GITHUB_TOKEN=sbx_secret_/m);
    for (const t of [...tokens, 'ghs_fake_']) expect(dump).not.toContain(t);
    for (const file of files(m.machine.dir)) {
      const text = readFileSync(file, 'latin1');
      for (const t of [...tokens, 'ghs_fake_']) expect(text.includes(t), file).toBe(false);
    }
  }, 60_000);
});
