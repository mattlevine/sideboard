import { readdirSync, readFileSync, statSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { changeGithubApp, readGithubApp } from './client/github-app.js';
import { workspaceOp, type PushItem } from './client/client-flows.js';
import { generateSigningKeyPair } from './keys.js';
import { createGithubAppInBrowser, githubGapNote } from './mac-github.js';
import { isGithubHost } from './workspace/wire.js';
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
    expect(await readGithubApp(env.mac)).toEqual({ supported: true, apps: [], missing: [] });
    const code = env.fake.code();
    // A phone is not the owner Mac.
    expect(await changeGithubApp(env.phone, { code })).toMatchObject({ ok: false, message: expect.stringContaining('only the owner Mac') });
    const made = await changeGithubApp(env.mac, { code });
    expect(made).toMatchObject({ ok: true, app: { owner: 'owner', slug: 'sideboard-cloud-test', installUrl: 'https://github.com/apps/sideboard-cloud-test/installations/new' } });
    const secrets = [env.fake.app.pem.split('\n')[1]!, 'fake-client-secret', 'fake-webhook-secret'];
    const seen = JSON.stringify([await readGithubApp(env.phone), made, env.stack.host.store.audit(), env.stack.relayLog, env.mac.state, env.phone.state]);
    for (const s of secrets) expect(seen).not.toContain(s);
    // Sealed with the vault: not readable on the host's volume either.
    const onDisk = readdirSync(env.stack.dataDir).filter((f) => statSync(join(env!.stack.dataDir, f)).isFile()).map((f) => readFileSync(join(env!.stack.dataDir, f), 'utf8')).join('\n');
    for (const s of secrets) expect(onDisk).not.toContain(s);
    // A code works once.
    expect(await changeGithubApp(env.mac, { code })).toMatchObject({ ok: false });
    expect(await changeGithubApp(env.mac, { remove: 'Owner' })).toMatchObject({ ok: true });
    expect(await readGithubApp(env.mac)).toEqual({ supported: true, apps: [], missing: [] });
  }, 30_000);

  it('is made from Settings on the Mac: a loopback form for GitHub, and only GitHub’s own redirect back is taken', async () => {
    env = await startGithubEnv({ app: false, organizations: ['acme'] });
    const client = env.mac;
    const githubApi = env.fake.url;
    /** Start the flow for an account, and read the form the browser would post. */
    const start = async (owner: string) => {
      let opened = '';
      const flow = createGithubAppInBrowser({ client, githubApi, owner, openUrl: (url) => void (opened = url) });
      await until(() => opened !== '', 5000, 'the browser');
      expect(opened).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/start$/);
      const form = await (await fetch(opened)).text();
      const action = /action="([^"]+)"/.exec(form)![1]!;
      const manifest = JSON.parse(/name="manifest" value="([^"]+)"/.exec(form)![1]!.replace(/&quot;/g, '"')) as Record<string, unknown>;
      return { flow, action, manifest, back: manifest.redirect_url as string, state: new URL(action).searchParams.get('state')! };
    };
    // A personal account’s app is registered on one page, an organization’s on its own.
    const personal = await start('owner');
    expect(personal.action).toMatch(/^https:\/\/github\.com\/settings\/apps\/new\?state=[0-9a-f]{32}$/);
    const { flow, action, manifest, back, state } = await start('acme');
    expect(await personal.flow).toMatchObject({ ok: false }); // a second start ends the first
    expect(action).toMatch(/^https:\/\/github\.com\/organizations\/acme\/settings\/apps\/new\?state=[0-9a-f]{32}$/);
    expect(manifest).toMatchObject({ public: false, default_events: [], default_permissions: { contents: 'write', pull_requests: 'write' } });
    expect(manifest.default_permissions).not.toHaveProperty('workflows');
    expect(manifest).not.toHaveProperty('hook_attributes');

    const code = env.fake.code('acme');
    expect((await fetch(`${back}?code=${code}&state=wrong`, { redirect: 'manual' })).status).toBe(400);
    expect((await fetch(new URL('/done', back), { redirect: 'manual' })).status).toBe(404);
    const done = await fetch(`${back}?code=${code}&state=${state}`, { redirect: 'manual' });
    expect(done.status).toBe(302);
    expect(done.headers.get('location')).toBe('https://github.com/apps/sideboard-cloud-acme/installations/new');
    expect(await flow).toMatchObject({ ok: true, message: expect.stringContaining('created for acme') });
    expect(await readGithubApp(env.mac)).toMatchObject({ apps: [{ owner: 'acme', slug: 'sideboard-cloud-acme' }] });

    // The browser was signed in as someone else: the app is theirs, and the person is told.
    const other = await start('acme');
    await fetch(`${other.back}?code=${env.fake.code('owner')}&state=${other.state}`, { redirect: 'manual' });
    expect(await other.flow).toMatchObject({ ok: true, message: expect.stringContaining('under owner, not acme') });

    for (const [name, said] of [['no/such', 'not a GitHub account name'], ['nobody-here', 'no account named nobody-here']] as const) {
      expect(await createGithubAppInBrowser({ client, githubApi, owner: name, openUrl: () => {} })).toMatchObject({ ok: false, message: expect.stringContaining(said) });
    }
  }, 30_000);

  it('is one per owner: each repo is reached with its own owner’s app, and a repo with none is named', async () => {
    env = await startGithubEnv({ app: false, repos: ['owner/repo', 'acme/site'], organizations: ['acme'] });
    const mine = await env.machine();
    const theirs = await env.machine({ project: '/repo/b', repo: 'acme/site' });
    const gaps = async () => (await readGithubApp(env!.mac))!.missing;
    expect(await gaps()).toEqual(expect.arrayContaining([{ repo: 'owner/repo', owner: 'owner', reason: 'no-app' }, { repo: 'acme/site', owner: 'acme', reason: 'no-app' }]));

    expect((await changeGithubApp(env.mac, { code: env.fake.code('owner') })).ok).toBe(true);
    expect(await gaps()).toEqual([{ repo: 'acme/site', owner: 'acme', reason: 'no-app' }]);
    expect(await githubGapNote(env.mac, 'Acme/Site')).toContain('acme/site has no GitHub App');
    expect(await githubGapNote(env.mac, 'owner/repo')).toBeUndefined();
    const launch = await theirs.launch();
    const open = () => theirs.request('POST', '/repos/acme/site/pulls', { token: launch.token, body: { head: 'x', base: 'main', title: 't' } });
    expect(await open()).toMatchObject({ status: 403, body: { message: expect.stringContaining('acme/site has no GitHub App') } });
    expect(env.fake.tokens.size).toBe(0); // the other owner’s app is never tried

    expect((await changeGithubApp(env.mac, { code: env.fake.code('acme') })).ok).toBe(true);
    expect(await gaps()).toEqual([]);
    env.fake.installed.delete('acme/site');
    expect(await open()).toMatchObject({ status: 403 });
    expect(await gaps()).toEqual([{ repo: 'acme/site', owner: 'acme', reason: 'not-installed', installUrl: 'https://github.com/apps/sideboard-cloud-acme/installations/new' }]);
    env.fake.installed.add('acme/site');
    const push = 'git checkout -qb feature && echo hi > f && git add f && git commit -qm f && git push -q origin feature';
    for (const [m, l, repo, dir] of [[theirs, launch, 'acme/site', 'site'], [mine, await mine.launch(), 'owner/repo', 'repo']] as const) {
      expect(await m.run(l.env, env.dir, 'git', 'clone', '-q', `https://github.com/${repo}.git`, dir)).toMatchObject({ code: 0 });
      expect(await m.run(l.env, join(env.dir, dir), 'sh', '-c', push)).toMatchObject({ code: 0 });
      expect(env.fake.sha(repo, 'feature')).toBeTruthy();
    }
    expect(await gaps()).toEqual([]);
    expect([...env.fake.tokens.values()].map((t) => t.repo).sort()).toEqual(['acme/site', 'owner/repo']);
    expect(env.audits('github-token').map((a) => [a.data.repo, a.data.app]).sort()).toEqual([['acme/site', env.fake.appFor('acme').id], ['owner/repo', env.fake.appFor('owner').id]]);

    // Removing one owner’s app leaves the other’s.
    expect(await changeGithubApp(env.mac, { remove: 'acme' })).toMatchObject({ ok: true });
    expect(await readGithubApp(env.mac)).toMatchObject({ apps: [{ owner: 'owner' }], missing: [{ repo: 'acme/site', reason: 'no-app' }] });
  }, 60_000);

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

  it('refuses a merge that names its own commit message or author, which the card does not show (SP check S4-14, fake github)', async () => {
    const { env, rest, gql, approveLate } = await setup();
    const pr = env.fake.openPr({ head: 'one' });
    const sha = env.fake.sha('owner/repo', 'one')!;
    await approveLate(pr.number, sha);
    for (const extra of [{ commit_title: 'x [skip ci]' }, { commit_message: 'x' }]) {
      expect(await rest(pr.number, { sha, ...extra })).toMatchObject({ status: 403, body: { message: expect.stringContaining('GitHub writes the merge commit') } });
    }
    for (const extra of [{ commitHeadline: 'x [skip ci]' }, { commitBody: 'x' }, { authorEmail: 'someone@example.com' }]) {
      const res = await gql('mutation($input: MergePullRequestInput!) { mergePullRequest(input: $input) { clientMutationId } }', { input: { pullRequestId: `PR_${pr.number}`, expectedHeadOid: sha, ...extra } });
      expect(res, Object.keys(extra)[0]).toMatchObject({ status: 403, body: { message: expect.stringContaining('GitHub writes the merge commit') } });
    }
    expect(reached(env)).toEqual([]);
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
    // Deleting a review or its comment can clear an unresolved conversation too.
    const unblock = [
      () => gql('mutation { deletePullRequestReviewComment(input: { id: "C" }) { clientMutationId } }'),
      () => gql('mutation { deletePullRequestReview(input: { pullRequestReviewId: "R" }) { clientMutationId } }'),
      () => m.request('DELETE', '/repos/owner/repo/pulls/comments/7', { token: launch.token }),
      () => m.request('DELETE', `/repos/owner/repo/pulls/${pr.number}/reviews/7`, { token: launch.token }),
    ];
    for (const attempt of unblock) expect(await attempt()).toMatchObject({ status: 403, body: { message: expect.stringContaining('auto-merge is on') } });
    expect((await m.request('PUT', `/repos/owner/repo/pulls/${pr.number}/update-branch`, { token: launch.token })).status).toBe(403);
    pr.autoMerge = false;
    expect((await m.run(launch.env, join(env.dir, 'co'), 'git', 'push', '-q', 'origin', 'one')).code).toBe(0);
    for (const attempt of unblock) expect((await attempt()).status).toBeLessThan(300);
  }, 60_000);
});

describe('S4: what the proxy judges is what GitHub receives', () => {
  const MERGE = 'mutation($oid: GitObjectID, $input: MergePullRequestInput) { mergePullRequest(input: { pullRequestId: "PR_1", expectedHeadOid: $oid }) { clientMutationId } }';

  it('a __proto__ variable cannot stand in for the head of an approved merge, or hide an approving review (SP check S4-13, fake github)', async () => {
    const { env, gql, approveLate } = await setup();
    const pr = env.fake.openPr({ head: 'one' });
    const sha = env.fake.sha('owner/repo', 'one')!;
    await approveLate(pr.number, sha);
    // A commit after the approval, pushed by someone else: GitHub must be given the approved head to refuse it.
    env.hooks.beforeForward = async () => void env.fake.commit('owner/repo', 'one');
    // As JSON.parse reads it, `__proto__` is a key like any other: GitHub sees no `$oid`.
    const variables = JSON.parse(`{"__proto__":{"oid":"${sha}"}}`) as Record<string, unknown>;
    const merge = await gql(MERGE, variables);
    expect(merge).toMatchObject({ status: 403, body: { message: expect.stringContaining('which commit') } });
    for (const [query, sent] of [
      ['mutation($__proto__: PullRequestReviewEvent) { addPullRequestReview(input: { pullRequestId: "PR_1", event: $__proto__ }) { clientMutationId } }', '{"__proto__":"APPROVE"}'],
      ['mutation($__proto__: PullRequestReviewEvent = APPROVE) { submitPullRequestReview(input: { pullRequestReviewId: "R", event: $__proto__ }) { clientMutationId } }', '{}'],
      ['mutation($__proto__: SubmitPullRequestReviewInput!) { submitPullRequestReview(input: $__proto__) { clientMutationId } }', '{"__proto__":{"event":"APPROVE"}}'],
    ] as const) {
      expect(await gql(query, JSON.parse(sent) as Record<string, unknown>), query).toMatchObject({ status: 403, body: { message: expect.stringContaining('does not approve') } });
    }
    expect(reached(env)).toEqual([]);
    expect(env.fake.merges).toEqual([]);
    expect(env.refusals()).toHaveLength(4);
  }, 60_000);

  it('a PR’s base cannot be changed, so an approval for one branch cannot land on another (SP check S4-11, fake github)', async () => {
    const { env, m, launch, answer, rest, gql } = await setup();
    env.fake.commit('owner/repo', 'scratch');
    const pr = env.fake.openPr({ head: 'one', base: 'scratch' });
    const sha = env.fake.sha('owner/repo', 'one')!;
    const main = env.fake.sha('owner/repo', 'main');
    const retarget = () => [
      m.request('PATCH', `/repos/owner/repo/pulls/${pr.number}`, { token: launch.token, body: { base: 'main' } }),
      gql('mutation($id: ID!) { updatePullRequest(input: { pullRequestId: $id, baseRefName: "main" }) { clientMutationId } }', { id: `PR_${pr.number}` }),
      gql('mutation($input: UpdatePullRequestInput!) { updatePullRequest(input: $input) { clientMutationId } }', { input: { pullRequestId: `PR_${pr.number}`, baseRefName: 'main' } }),
    ];
    // Between the proxy's last look at the PR and the merge it sends.
    let between: number[] = [];
    env.hooks.beforeForward = async () => void (between = (await Promise.all(retarget())).map((r) => r.status));
    const held = rest(pr.number, { sha });
    await answer(pr.number);
    expect((await held).status).toBe(200);
    expect(between).toEqual([403, 403, 403]);
    expect(pr.base).toBe('scratch');
    expect(env.fake.sha('owner/repo', 'main')).toBe(main);
    // Anything else about the PR may still change.
    expect((await m.request('PATCH', `/repos/owner/repo/pulls/${pr.number}`, { token: launch.token, body: { title: 'new' } })).status).toBeLessThan(300);
    expect((await gql('mutation($input: UpdatePullRequestInput!) { updatePullRequest(input: $input) { clientMutationId } }', { input: { pullRequestId: `PR_${pr.number}`, body: 'new' } })).status).toBe(200);
  }, 60_000);

  it('the contents API takes a branch by its name only, not another spelling of the default branch (SP check S4-4, fake github)', async () => {
    const { env, m, launch } = await setup();
    for (const branch of ['refs/heads/main', 'heads/main', 'Refs/Heads/main', 'refs/heads/feature', 'refs/tags/v1', 'HEAD', '@']) {
      for (const method of ['PUT', 'DELETE']) {
        const res = await m.request(method, '/repos/owner/repo/contents/a.txt', { token: launch.token, body: { message: 'm', content: 'aGk=', sha: 'x', branch } });
        expect(res.status, `${method} ${branch}`).toBe(403);
      }
    }
    expect((await m.request('DELETE', '/repos/owner/repo/git/refs/heads/refs/heads/main', { token: launch.token })).status).toBe(403);
    expect((await m.request('POST', '/repos/owner/repo/git/refs', { token: launch.token, body: { ref: 'refs/heads/heads/main', sha: 'x' } })).status).toBe(403);
    expect(env.fake.requests.filter((r) => r.method !== 'GET' && r.path.startsWith('/repos/'))).toEqual([]);
  }, 60_000);

  it('a branch other PRs merge into stays refused after the agent opens its own PR from it (SP check S4-4, fake github)', async () => {
    const { env, m, launch } = await setup();
    env.fake.commit('owner/repo', 'release');
    const theirs = env.fake.openPr({ head: 'fix', base: 'release' });
    const before = env.fake.sha('owner/repo', 'release');
    const opened = await m.request('POST', '/repos/owner/repo/pulls', { token: launch.token, body: { head: 'release', base: 'main', title: 'mine' } });
    expect(opened.status).toBe(201);
    expect((await m.run(launch.env, env.dir, 'git', 'clone', '-q', '-b', 'release', 'https://github.com/owner/repo.git', 'co')).code).toBe(0);
    for (const command of ['git commit -q --allow-empty -m x && git push origin release', 'git push --force origin HEAD~2:release', 'git push origin :release']) {
      const res = await m.run(launch.env, join(env.dir, 'co'), 'sh', '-c', command);
      expect(res.code, command).not.toBe(0);
      expect(res.out, command).toContain('pull requests merge into release');
    }
    const contents = await m.request('PUT', '/repos/owner/repo/contents/a.txt', { token: launch.token, body: { message: 'm', content: 'aGk=', branch: 'release' } });
    expect(contents).toMatchObject({ status: 403, body: { message: expect.stringContaining('merge into release') } });
    // Closing the other PR does not lift it: it can be reopened over what was pushed. Nor does its merge.
    expect((await m.request('PATCH', `/repos/owner/repo/pulls/${theirs.number}`, { token: launch.token, body: { state: 'closed' } })).status).toBeLessThan(300);
    theirs.state = 'closed';
    for (const merged of [false, true]) {
      theirs.merged = merged;
      const res = await m.run(launch.env, join(env.dir, 'co'), 'git', 'push', 'origin', 'release');
      expect(res.code, `merged: ${merged}`).not.toBe(0);
      expect(res.out, `merged: ${merged}`).toContain('pull requests merge into release');
    }
    expect(env.fake.sha('owner/repo', 'release')).toBe(before);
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
    const theirs = [item('GH_TOKEN', tokens[0]!), item('REGISTRY_AUTH', tokens[1]!), item('UPSTREAM', `https://x-access-token:${tokens[2]}@github.com/owner/repo.git`)];
    env = await startGithubEnv({ items: [...theirs, item('OTHER_KEY', other)] });
    // The host does not keep a GitHub token it is sent.
    const vault = env.stack.host.store.vault();
    expect(vault.items.map((i) => i.name)).toEqual(['OTHER_KEY']);
    expect(env.audits('push-refused').map((a) => a.data.reason)).toEqual(theirs.map(() => expect.stringContaining('never sent to the cloud')));
    // One already in the vault is withheld from every launch all the same.
    env.stack.host.store.saveVault({ ...vault, items: [...vault.items, ...theirs] });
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

/**
 * An env file reaches a workspace whole (§25.5) and may hold the person's own
 * token, which could merge with no approval. Here the fake GitHub takes such a
 * token for full access, so any route that carried it would show.
 */
describe('S4: no GitHub credential but the App’s gets through, on any route (SP check S4-4, fake github)', () => {
  it('refuses the person’s own token on every host, spelling, port and protocol of GitHub', async () => {
    const { env, m, launch } = await setup();
    const personal = `ghp_${'Personal0'.repeat(4)}`;
    env.fake.tokens.set(personal, { repo: 'owner/repo', expiresAt: Number.MAX_SAFE_INTEGER });
    const pr = env.fake.openPr({ head: 'feature' });
    const sha = env.fake.sha('owner/repo', 'feature')!;
    const main = env.fake.sha('owner/repo', 'main');
    // Names beyond the default allowlist, as a project's egress_allow could add them.
    const wide = await env.machine({ project: '/repo/b', workspaceId: 'ws_wide00000001', allow: ['ghcr.io', '*.github.com', 'api.githubcopilot.com', 'models.github.ai', 'pkg.githubusercontent.com'] });
    const basic = (user: string, pass: string) => `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
    const merge = (input: Parameters<typeof m.request>[2], path = MERGE_PATH(pr.number), on = m) => on.request('PUT', path, { body: { sha }, ...input }).then((r) => r.status);

    // api.github.com, with the token wherever it can be put.
    for (const authorization of [`token ${personal}`, `Bearer ${personal}`, basic('x-access-token', personal), basic(personal, ''), basic(personal, launch.token)]) {
      expect(await merge({ headers: { authorization } }), authorization.slice(0, 6)).toBe(401);
    }
    expect(await merge({ token: launch.token, headers: { cookie: 'user_session=madeup' } })).toBe(401);
    expect(await merge({ token: launch.token, headers: { 'x-token': personal } })).toBe(401);
    expect(await merge({}, `${MERGE_PATH(pr.number)}?access_token=${personal}`)).toBe(401);
    expect(await merge({ token: launch.token }, `${MERGE_PATH(pr.number)}?t=%67${personal.slice(1)}`)).toBe(401);
    expect((await m.request('POST', '/graphql', { token: personal, body: { query: `mutation { mergePullRequest(input: { pullRequestId: "PR_${pr.number}", expectedHeadOid: "${sha}" }) { clientMutationId } }` } })).status).toBe(401);

    // Other spellings of the name, and every other GitHub host.
    const defaults = ['api.github.com.', 'api.github.com..', 'API.GitHub.com', 'github.com.', 'codeload.github.com', 'raw.githubusercontent.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'];
    const added = ['uploads.github.com', 'ghcr.io', 'api.githubcopilot.com', 'models.github.ai', 'pkg.githubusercontent.com'];
    for (const [on, hosts] of [[m, defaults], [wide, added]] as const) {
      for (const host of hosts) {
        // Status 0: the connection was not even made.
        const status = (input: { headers?: Record<string, string> }) => on.request('PUT', MERGE_PATH(pr.number), { host, body: { sha }, ...input }).then((r) => r.status, () => 0);
        expect([0, 401, 403], host).toContain(await status({ headers: { authorization: `token ${personal}` } }));
        const read = await on.request('GET', '/x', { host, token: personal }).then((r) => r.status, () => 0);
        expect([0, 401, 403], `GET ${host}`).toContain(read);
      }
    }
    // One connection, one name: a GitHub download host does not front the API.
    expect((await m.request('GET', '/user', { host: 'codeload.github.com', token: personal, headers: { host: 'api.github.com' } })).status).toBe(421);
    // Plain HTTP to any of them, and SSH on 443.
    for (const host of ['api.github.com', 'github.com.', 'raw.githubusercontent.com']) {
      const status = await new Promise<number>((resolve, reject) => {
        httpRequest({ host: '127.0.0.1', port: m.httpPort, method: 'PUT', path: MERGE_PATH(pr.number), agent: false, headers: { host, authorization: `token ${personal}` } }, (r) => resolve(r.statusCode ?? 0)).on('error', reject).end();
      });
      expect(status, `http ${host}`).toBe(403);
    }
    await new Promise<void>((resolve) => {
      const ssh = connect(m.tlsPort, '127.0.0.1', () => ssh.write('SSH-2.0-OpenSSH\r\n'));
      ssh.on('error', () => {});
      ssh.on('close', () => resolve());
      ssh.resume();
    });

    // git, as an env file or a remote URL would give it the token.
    expect((await m.run(launch.env, env.dir, 'git', 'clone', '-q', 'https://github.com/owner/repo.git', 'co')).code).toBe(0);
    const co = join(env.dir, 'co');
    await m.run(launch.env, co, 'sh', '-c', 'git checkout -qb mine && git commit -q --allow-empty -m x');
    const pushes: [Record<string, string>, string[]][] = [
      [launch.env, ['push', `https://x-access-token:${personal}@github.com/owner/repo.git`, 'mine']],
      [launch.env, ['push', `https://${personal}@github.com./owner/repo.git`, 'mine']],
      [{ ...launch.env, GH_TOKEN: personal, GITHUB_TOKEN: personal }, ['push', 'origin', 'mine']],
      [launch.env, ['-c', `http.extraHeader=Authorization: Basic ${Buffer.from(`x:${personal}`).toString('base64')}`, 'push', 'origin', 'mine']],
      [launch.env, ['-c', `http.cookieFile=/dev/null`, '-c', `http.extraHeader=Cookie: t=${personal}`, 'push', 'origin', 'mine']],
    ];
    for (const [variables, args] of pushes) expect((await m.run(variables, co, 'git', ...args)).code, args.join(' ').replace(personal, '…')).not.toBe(0);

    // Nothing carried it, nothing went around the cloud host, and nothing changed.
    const seen = env.fake.requests.map((r) => {
      const auth = /^Basic (.+)$/i.exec(r.authorization ?? '')?.[1];
      return `${r.path} ${JSON.stringify(r.headers)} ${r.body} ${auth ? Buffer.from(auth, 'base64').toString() : ''}`;
    });
    expect(seen.filter((line) => line.includes(personal) || line.includes('user_session'))).toEqual([]);
    expect(env.carriedDirect.filter(isGithubHost)).toEqual([]);
    expect(env.fake.merges).toEqual([]);
    expect(env.fake.sha('owner/repo', 'mine')).toBeNull();
    expect(env.fake.sha('owner/repo', 'main')).toBe(main);
    expect(env.refusals().filter((r) => r.includes('your own') || r.includes('cookie')).length).toBeGreaterThan(5);
    // The same push with the launch's own credential goes through: the refusals above were about the token.
    expect((await m.run(launch.env, co, 'git', 'push', '-q', 'origin', 'mine')).code).toBe(0);
  }, 120_000);

  it('still reads GitHub’s download hosts, with the App’s token for the workspace’s own files', async () => {
    const { env, m, launch } = await setup();
    const sent = () => env!.fake.requests.filter((r) => r.path.startsWith('/_host/')).map((r) => [r.path, (r.authorization ?? '').slice(0, 15)]);
    await m.request('GET', '/other/lib/tar.gz/v1', { host: 'codeload.github.com' });
    await m.request('GET', '/owner/repo/main/README.md', { host: 'raw.githubusercontent.com', token: launch.token });
    await m.request('GET', '/other/lib/main/README.md', { host: 'raw.githubusercontent.com', token: launch.token });
    await m.request('GET', '/asset/1?sig=abc%3D&jwt=x.y.z', { host: 'release-assets.githubusercontent.com' });
    expect(sent()).toEqual([
      ['/_host/codeload.github.com/other/lib/tar.gz/v1', ''],
      ['/_host/raw.githubusercontent.com/owner/repo/main/README.md', 'token ghs_fake_'],
      ['/_host/raw.githubusercontent.com/other/lib/main/README.md', ''],
      ['/_host/release-assets.githubusercontent.com/asset/1?sig=abc%3D&jwt=x.y.z', ''],
    ]);
    expect((await m.request('POST', '/x', { host: 'uploads.github.com', token: launch.token }).then((r) => r.status, () => 0))).toBeOneOf([0, 403]);
    expect(env.carriedDirect.filter(isGithubHost)).toEqual([]);
  }, 60_000);
});
