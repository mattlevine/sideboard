import { execFileSync, spawn } from 'node:child_process';
import { generateKeyPairSync, randomBytes, verify, type KeyObject } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Kind, parse, valueFromASTUntyped, type FieldNode, type OperationDefinitionNode } from 'graphql';
import { fakeIssues } from './fake-github-issues.js';

/**
 * GitHub as the cloud host's proxy sees it, in one process (docs/system/self-hosted-cloud.md
 * §16 S4): the app manifest conversion, installation tokens (the JWT is
 * checked against the app's key), the few REST and GraphQL calls the proxy and
 * a merge make, and git smart HTTP through `git http-backend` on real bare
 * repositories. There is one private app per owner, as on GitHub: it installs
 * only on that owner's repositories. The apps' keys are made up here; nothing
 * talks to github.com.
 */

export type FakePr = { number: number; repo: string; title: string; head: string; base: string; state: 'open' | 'closed'; merged: boolean; autoMerge: boolean };

export type FakeRequest = { method: string; path: string; authorization: string | null; headers: IncomingHttpHeaders; body: string };

type FakeApp = { id: number; slug: string; name: string; client_id: string; pem: string; html_url: string; client_secret: string; webhook_secret: string; owner: { login: string }; publicKey: KeyObject };

export type FakeGithub = Awaited<ReturnType<typeof startFakeGithub>>;

const gitEnv = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };

export async function startFakeGithub(repoNames: string[] = ['owner/repo', 'owner/other'], opts: { publicRepos?: string[]; organizations?: string[] } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'fake-github-'));
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, env: gitEnv, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
  const bare = (repo: string) => join(root, `${repo}.git`);
  for (const repo of repoNames) {
    mkdirSync(bare(repo), { recursive: true });
    git(bare(repo), 'init', '--bare', '-q', '-b', 'main');
    const seed = join(root, 'seed', repo);
    mkdirSync(seed, { recursive: true });
    git(seed, 'init', '-q', '-b', 'main');
    writeFileSync(join(seed, 'README.md'), `${repo}\n`);
    git(seed, 'add', '.');
    git(seed, 'commit', '-q', '-m', 'first');
    git(seed, 'push', '-q', bare(repo), 'main');
  }

  const quiet = (run: () => unknown): boolean => {
    try {
      run();
      return true;
    } catch {
      return false;
    }
  };

  const ownerOf = (repo: string) => repo.split('/')[0]!;
  const accounts = new Set([...repoNames.map(ownerOf), ...(opts.organizations ?? [])]);
  const apps = new Map<string, FakeApp>();
  const makeApp = (owner: string): FakeApp => {
    const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const n = apps.size;
    const slug = n ? `sideboard-cloud-${owner}` : 'sideboard-cloud-test';
    return { id: 424242 + n, slug, name: n ? `Sideboard cloud ${owner}` : 'Sideboard cloud test', client_id: n ? `Iv23testclient${n}` : 'Iv23testclient', pem: keys.privateKey.export({ type: 'pkcs1', format: 'pem' }) as string, html_url: `https://github.com/apps/${slug}`, client_secret: 'fake-client-secret', webhook_secret: 'fake-webhook-secret', owner: { login: owner }, publicKey: keys.publicKey };
  };
  const appFor = (owner: string): FakeApp => {
    const app = apps.get(owner) ?? makeApp(owner);
    apps.set(owner, app);
    return app;
  };
  const app = appFor(ownerOf(repoNames[0]!));
  const codes = new Map<string, FakeApp>();
  const installed = new Set(repoNames);
  const tokens = new Map<string, { repo: string; expiresAt: number }>();
  const requests: FakeRequest[] = [];
  const prs: FakePr[] = [];
  const queued = new Set<string>(); // `repo:branch` that requires a merge queue
  const merges: { repo: string; pr: number; sha: string; via: 'rest' | 'graphql' }[] = [];
  const state = { now: () => Date.now() };
  const issues = fakeIssues();

  const sha = (repo: string, branch: string): string | null => {
    try {
      return git(bare(repo), 'rev-parse', '--verify', '-q', `refs/heads/${branch}`);
    } catch {
      return null;
    }
  };

  /** A new commit on a branch (as anyone with access might push it). */
  const commit = (repo: string, branch: string, from = 'main'): string => {
    const tip = sha(repo, branch) ?? sha(repo, from)!;
    const tree = git(bare(repo), 'rev-parse', `${tip}^{tree}`);
    const next = git(bare(repo), 'commit-tree', tree, '-p', tip, '-m', `more ${randomBytes(4).toString('hex')}`);
    git(bare(repo), 'update-ref', `refs/heads/${branch}`, next);
    return next;
  };

  const openPr = (input: Partial<FakePr> & { head: string }): FakePr => {
    const pr: FakePr = { number: prs.length + 1, repo: 'owner/repo', title: `PR from ${input.head}`, base: 'main', state: 'open', merged: false, autoMerge: false, ...input };
    if (!sha(pr.repo, pr.head)) commit(pr.repo, pr.head);
    prs.push(pr);
    return pr;
  };

  const send = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
    res.end(text);
  };

  const body = (req: IncomingMessage) =>
    new Promise<Buffer>((resolve) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks)));
    });

  const tokenRepo = (authorization: string | null): string | null => {
    if (!authorization) return null;
    const basic = /^Basic (.+)$/i.exec(authorization);
    const value = basic ? Buffer.from(basic[1]!, 'base64').toString().split(':')[1] : /^(?:Bearer|token) (.+)$/i.exec(authorization)?.[1];
    const t = value ? tokens.get(value) : undefined;
    return t && t.expiresAt > state.now() ? t.repo : null;
  };

  /** The app a JWT is signed by, or null. */
  const jwtApp = (authorization: string | null): FakeApp | null => {
    const jwt = /^Bearer (.+)$/.exec(authorization ?? '')?.[1]?.split('.');
    if (!jwt || jwt.length !== 3) return null;
    const claims = JSON.parse(Buffer.from(jwt[1]!, 'base64url').toString()) as { iss: string; exp: number; iat: number };
    const by = [...apps.values()].find((a) => a.client_id === claims.iss);
    return by && claims.exp - claims.iat <= 600 && claims.exp * 1000 > state.now() && verify('sha256', Buffer.from(`${jwt[0]}.${jwt[1]}`), by.publicKey, Buffer.from(jwt[2]!, 'base64url')) ? by : null;
  };
  const installedFor = (by: { owner: { login: string } }, repo: string | undefined): repo is string => !!repo && installed.has(repo) && ownerOf(repo) === by.owner.login;

  const view = (pr: FakePr) => ({ number: pr.number, title: pr.title, state: pr.state, merged: pr.merged, auto_merge: pr.autoMerge ? { merge_method: 'merge' } : null, base: { ref: pr.base }, head: { ref: pr.head, sha: sha(pr.repo, pr.head), repo: { full_name: pr.repo } } });

  /** As on GitHub, the head is checked only when the call names one. */
  const merge = (pr: FakePr, expected: string | null | undefined, via: 'rest' | 'graphql'): boolean => {
    const head = sha(pr.repo, pr.head)!;
    if (expected != null && head !== expected) return false;
    git(bare(pr.repo), 'update-ref', `refs/heads/${pr.base}`, head);
    pr.merged = true;
    pr.state = 'closed';
    merges.push({ repo: pr.repo, pr: pr.number, sha: head, via });
    return true;
  };

  const graphql = (res: ServerResponse, repo: string, payload: { query: string; variables?: Record<string, unknown>; operationName?: string }) => {
    const doc = parse(payload.query);
    const op = doc.definitions.find((d): d is OperationDefinitionNode => d.kind === Kind.OPERATION_DEFINITION)!;
    const field = op.selectionSet.selections[0] as FieldNode;
    // As GitHub does: only declared variables, read by their own names, else their defaults.
    const variables = Object.create(null) as Record<string, unknown>;
    for (const v of op.variableDefinitions ?? []) {
      const name = v.variable.name.value;
      if (payload.variables && Object.hasOwn(payload.variables, name)) variables[name] = payload.variables[name];
      else if (v.defaultValue) variables[name] = valueFromASTUntyped(v.defaultValue);
    }
    const args = Object.fromEntries((field.arguments ?? []).map((a) => [a.name.value, valueFromASTUntyped(a.value, variables)])) as Record<string, any>;
    const byNode = (id: unknown) => prs.find((p) => `PR_${p.number}` === id);
    if (field.name.value === 'node') {
      const pr = byNode(args.id);
      return send(res, 200, { data: { node: pr ? { number: pr.number, repository: { nameWithOwner: pr.repo } } : null } });
    }
    if (field.name.value === 'repository' && payload.query.includes('mergeQueue')) {
      return send(res, 200, { data: { repository: { mergeQueue: queued.has(`${repo}:${payload.variables?.branch}`) ? { id: 'MQ_1' } : null } } });
    }
    if (field.name.value === 'mergePullRequest') {
      const pr = byNode(args.input.pullRequestId);
      if (!pr || pr.repo !== repo || !merge(pr, args.input.expectedHeadOid, 'graphql')) return send(res, 200, { data: { mergePullRequest: null }, errors: [{ message: 'Head branch was modified. Review and try the merge again.' }] });
      return send(res, 200, { data: { mergePullRequest: { pullRequest: { number: pr.number, merged: true } } } });
    }
    if (field.name.value === 'updatePullRequest') {
      const pr = byNode(args.input.pullRequestId);
      if (pr && args.input.baseRefName) pr.base = args.input.baseRefName;
    }
    return send(res, 200, { data: { [field.name.value]: { ok: true } } });
  };

  const gitHttp = (req: IncomingMessage, res: ServerResponse, url: URL, repo: string, rest: string) => {
    const writes = rest === 'git-receive-pack' || url.searchParams.get('service') === 'git-receive-pack';
    const holds = tokenRepo(req.headers.authorization ?? null) === repo;
    if (!holds && (writes || !opts.publicRepos?.includes(repo))) {
      req.resume();
      res.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"', 'content-length': 0 });
      return void res.end();
    }
    const child = spawn('git', ['http-backend'], {
      env: {
        ...gitEnv,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: `/${repo}.git/${rest}`,
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method ?? 'GET',
        REMOTE_USER: 'x-access-token',
        CONTENT_TYPE: req.headers['content-type'] ?? '',
        ...(req.headers['content-length'] ? { CONTENT_LENGTH: req.headers['content-length'] } : {}),
        ...(req.headers['content-encoding'] ? { HTTP_CONTENT_ENCODING: req.headers['content-encoding'] } : {}),
        ...(req.headers['git-protocol'] ? { GIT_PROTOCOL: String(req.headers['git-protocol']) } : {}),
      },
    });
    req.pipe(child.stdin);
    child.stdin.on('error', () => {});
    let head = Buffer.alloc(0);
    let started = false;
    child.stdout.on('data', (chunk: Buffer) => {
      if (started) return void res.write(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end < 0) return;
      started = true;
      const headers: Record<string, string> = {};
      let status = 200;
      for (const line of head.subarray(0, end).toString().split('\r\n')) {
        const [name, value] = [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()];
        if (name.toLowerCase() === 'status') status = parseInt(value, 10);
        else headers[name.toLowerCase()] = value;
      }
      res.writeHead(status, headers);
      res.write(head.subarray(end + 4));
    });
    child.on('close', () => res.end());
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const authorization = req.headers.authorization ?? null;
    const gitPath = /^\/([^/]+\/[^/]+?)(?:\.git)?\/(info\/refs|git-upload-pack|git-receive-pack)$/.exec(url.pathname);
    if (gitPath) {
      requests.push({ method: req.method!, path: req.url!, authorization, headers: req.headers, body: '' });
      return gitHttp(req, res, url, gitPath[1]!, gitPath[2]!);
    }
    const raw = (await body(req)).toString('utf8');
    requests.push({ method: req.method!, path: req.url!, authorization, headers: req.headers, body: raw });
    const json = () => (raw ? (JSON.parse(raw) as any) : {});
    let m: RegExpExecArray | null;

    if ((m = /^\/app-manifests\/([^/]+)\/conversions$/.exec(url.pathname)) && req.method === 'POST') {
      const made = codes.get(m[1]!);
      if (!codes.delete(m[1]!) || !made) return send(res, 404, { message: 'Not Found' });
      const { publicKey: _kept, ...conversion } = made;
      return send(res, 201, conversion);
    }
    if ((m = /^\/users\/([^/]+)$/.exec(url.pathname))) {
      return accounts.has(m[1]!) ? send(res, 200, { login: m[1], type: opts.organizations?.includes(m[1]!) ? 'Organization' : 'User' }) : send(res, 404, { message: 'Not Found' });
    }
    if ((m = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(url.pathname))) {
      const by = jwtApp(authorization);
      if (!by) return send(res, 401, { message: 'A JSON web token could not be decoded' });
      return installedFor(by, m[1]) ? send(res, 200, { id: 1000 + repoNames.indexOf(m[1]!) }) : send(res, 404, { message: 'Not Found' });
    }
    if ((m = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(url.pathname)) && req.method === 'POST') {
      const by = jwtApp(authorization);
      if (!by) return send(res, 401, { message: 'A JSON web token could not be decoded' });
      const [name] = json().repositories as string[];
      const repo = repoNames.find((r) => r.split('/')[1] === name && installedFor(by, r));
      if (!repo) return send(res, 422, { message: 'no such repository' });
      const token = `ghs_fake_${randomBytes(18).toString('hex')}`;
      tokens.set(token, { repo, expiresAt: state.now() + 3600_000 });
      return send(res, 201, { token, expires_at: new Date(state.now() + 3600_000).toISOString() });
    }
    if (url.pathname === '/installation/token' && req.method === 'DELETE') {
      tokens.delete(/^Bearer (.+)$/.exec(authorization ?? '')?.[1] ?? '');
      res.writeHead(204);
      return void res.end();
    }

    const holds = tokenRepo(authorization);
    if (url.pathname === '/graphql') {
      if (!holds) return send(res, 401, { message: 'Bad credentials' });
      return graphql(res, holds, json());
    }
    if (issues.handle(req, res, url, raw, holds)) return;
    if ((m = /^\/repos\/([^/]+\/[^/]+)(\/.*)?$/.exec(url.pathname))) {
      const repo = m[1]!;
      const tail = m[2] ?? '';
      if (!repoNames.includes(repo)) return send(res, 404, { message: 'Not Found' });
      if (holds !== repo && !(req.method === 'GET' && opts.publicRepos?.includes(repo))) return send(res, 404, { message: 'Not Found' });
      if (tail === '' && req.method === 'GET') return send(res, 200, { full_name: repo, default_branch: 'main' });
      if (tail === '/pulls' && req.method === 'GET') {
        const head = url.searchParams.get('head')?.split(':')[1];
        const base = url.searchParams.get('base');
        const wanted = url.searchParams.get('state') ?? 'open';
        return send(res, 200, prs.filter((p) => p.repo === repo && (wanted === 'all' || p.state === wanted) && (!head || p.head === head) && (!base || p.base === base)).map(view));
      }
      if (tail === '/pulls' && req.method === 'POST') {
        const { head, base, title } = json();
        return send(res, 201, view(openPr({ repo, head, base, title })));
      }
      let p: RegExpExecArray | null;
      if ((p = /^\/compare\/([0-9a-f]{40})\.\.\.([0-9a-f]{40})$/.exec(tail)) && req.method === 'GET') {
        const [, from, to] = p as unknown as [string, string, string];
        const known = (c: string) => quiet(() => git(bare(repo), 'cat-file', '-e', `${c}^{commit}`));
        if (!known(from) || !known(to)) return send(res, 404, { message: 'Not Found' });
        const behind = (x: string, y: string) => quiet(() => git(bare(repo), 'merge-base', '--is-ancestor', x, y));
        return send(res, 200, { status: from === to ? 'identical' : behind(from, to) ? 'ahead' : behind(to, from) ? 'behind' : 'diverged' });
      }
      if ((p = /^\/pulls\/(\d+)(\/merge)?$/.exec(tail))) {
        const pr = prs.find((x) => x.repo === repo && x.number === Number(p![1]));
        if (!pr) return send(res, 404, { message: 'Not Found' });
        if (!p[2] && req.method === 'GET') return send(res, 200, view(pr));
        if (!p[2] && req.method === 'PATCH') {
          if (json().base) pr.base = json().base;
          return send(res, 200, view(pr));
        }
        if (p[2] && req.method === 'PUT') {
          return merge(pr, json().sha, 'rest') ? send(res, 200, { merged: true, sha: sha(repo, pr.base) }) : send(res, 409, { message: 'Head branch was modified. Review and try the merge again.' });
        }
      }
      return send(res, req.method === 'GET' ? 200 : 201, {});
    }
    return send(res, 404, { message: 'Not Found' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  return {
    url,
    upstream: { api: url, git: url, other: (host: string) => `${url}/_host/${host}` },
    /** The first repo's owner's app. */
    app,
    appFor,
    /** A manifest code, as GitHub's redirect would carry it, for an app made under `owner`. */
    code(owner = ownerOf(repoNames[0]!)) {
      const code = `code-${randomBytes(8).toString('hex')}`;
      codes.set(code, appFor(owner));
      return code;
    },
    installed,
    issues,
    tokens,
    requests,
    prs,
    queued,
    merges,
    openPr,
    commit,
    sha,
    bare,
    git,
    state,
    async close() {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(root, { recursive: true, force: true });
    },
  };
}
