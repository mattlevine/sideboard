import http, { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from 'node:http';
import https from 'node:https';
import type { CloudHost } from '../host/cloud-host.js';
import type { MachineRecord } from '../host/router.js';
import { raiseCard, resolveCard } from '../host/host-journal-ops.js';
import type { ApprovalPayload } from '../approvals.js';
import type { LaunchBinding } from '../workspace/wire.js';
import { appView, convertManifest, GITHUB_UPSTREAM, githubHeaders, InstallationTokens, NotInstalledError, type GithubApp, type GithubAppView, type GithubUpstream } from './app.js';
import { graphqlVerdict } from './graphql-policy.js';
import { MergeGate } from './merge-gate.js';
import { gitRequest, parsePushCommands, pathSegments, pushRejection, pushVerdict, restWriteVerdict, sameRepo, type GitRequest, type MergeCall, type Need } from './policy.js';

/**
 * The cloud host's GitHub proxy (docs/system/self-hosted-cloud.md §2.5, §16
 * S4). A workspace's git and API calls for github.com and api.github.com
 * arrive on 8791 (`/inject/<host>/…`) from its egress proxy. The agent holds
 * only a placeholder, good for this launch; the host judges the request
 * (policy.ts, graphql-policy.ts), and only then sends it on with a one-hour
 * token for the workspace's one repo. Every refusal is audited.
 */

export type GithubProxyOptions = {
  /** Where GitHub is (tests: a fake). */
  upstream?: GithubUpstream;
  /** How long a held merge waits for a person. */
  askMs?: number;
  /** Test hook (§16 S4 check 13): runs after the merge was judged and approved, before it is forwarded. */
  beforeForward?: () => Promise<void>;
};

type Ctx = { req: IncomingMessage; res: ServerResponse; machine: MachineRecord; repo: string; branch: string; host: 'github.com' | 'api.github.com'; rawPath: string; query: string; git: boolean; binding: LaunchBinding | null; abort: AbortController };

type PullRequest = { number: number; title: string; state: string; merged: boolean; base: string; head: string; headRepo: string; headSha: string; autoMerge: boolean };

const MAX_API_BODY = 40 * 1024 * 1024;
const MAX_GRAPHQL_BODY = 1024 * 1024;
const MAX_COMMANDS = 1024 * 1024;
const REQUEST_HEADERS = ['accept', 'accept-encoding', 'content-encoding', 'content-type', 'git-protocol', 'graphql-features', 'if-modified-since', 'if-none-match', 'range', 'user-agent', 'x-github-api-version'];
const DROPPED_RESPONSE = /^(connection|keep-alive|transfer-encoding|upgrade|proxy-.*|set-cookie|strict-transport-security|alt-svc|trailer)$/i;

class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** The credential the request carries: a placeholder, or somebody else's. */
function presented(req: IncomingMessage): string | null {
  const header = req.headers.authorization?.trim();
  if (!header) return null;
  const basic = /^Basic\s+([A-Za-z0-9+/=]+)$/i.exec(header);
  if (basic) {
    const text = Buffer.from(basic[1]!, 'base64').toString('utf8');
    const at = text.indexOf(':');
    const user = at < 0 ? text : text.slice(0, at);
    const pass = at < 0 ? '' : text.slice(at + 1);
    return pass || (user === 'x-access-token' || !user ? null : user);
  }
  return /^(?:Bearer|token)\s+(\S+)$/i.exec(header)?.[1] ?? header;
}

function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new Refused(413, 'the request is too large'));
        req.pause();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function json(buf: Buffer): unknown {
  if (buf.length === 0) return undefined;
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    throw new Refused(400, 'the request body must be JSON');
  }
}

export class GithubProxy {
  readonly gate: MergeGate;
  readonly tokens: InstallationTokens;
  upstream: GithubUpstream;
  beforeForward: (() => Promise<void>) | null;
  private readonly live = new Map<string, Set<AbortController>>();

  constructor(
    private readonly cloud: CloudHost,
    opts: GithubProxyOptions = {},
  ) {
    this.upstream = opts.upstream ?? GITHUB_UPSTREAM;
    this.beforeForward = opts.beforeForward ?? null;
    this.tokens = new InstallationTokens(
      () => this.app(),
      () => this.upstream,
      () => cloud.now(),
      (event, data) => cloud.audit(event, data),
    );
    this.gate = new MergeGate(
      {
        boot: cloud.boot,
        now: () => cloud.now(),
        audit: (event, data) => cloud.audit(event, data),
        raiseCard: (card) => raiseCard(cloud, card),
        resolveCard: (askId, by) => resolveCard(cloud, askId, by),
      },
      opts.askMs,
    );
    // A launch that ended (exit, revoke, Lock) cannot finish a request it had open.
    cloud.router.bearers.onEnd((ended) => {
      for (const b of ended) for (const a of this.live.get(b.launchId) ?? []) a.abort();
    });
  }

  // ── The app (Settings → Cloud) ───────────────────────────────────────────

  private app(): GithubApp | null {
    return this.cloud.locked ? null : (this.cloud.store.vault().github ?? null);
  }

  view(): GithubAppView | null {
    const app = this.app();
    return app ? appView(app) : null;
  }

  /** Turn a manifest `code` into the app, and keep its key here, sealed with the vault. */
  async register(code: string): Promise<GithubAppView> {
    const app = await convertManifest(this.upstream, code, this.cloud.now());
    if (this.cloud.locked) throw new Error('locked');
    void this.tokens.dropAll();
    this.cloud.store.saveVault({ ...this.cloud.store.vault(), github: app });
    this.cloud.audit('github-app-registered', { app: app.appId, slug: app.slug });
    return appView(app);
  }

  /** Forget the key and every token. Deleting the app itself is done on GitHub. */
  async remove(): Promise<void> {
    const vault = this.cloud.store.vault();
    if (!vault.github) return;
    const app = vault.github;
    const next = { ...vault };
    delete next.github;
    this.cloud.store.saveVault(next);
    this.cloud.audit('github-app-removed', { app: app.appId, slug: app.slug });
    await this.tokens.dropAll();
  }

  /** Lock, or the host stopping. */
  endAll(): void {
    this.gate.endAll();
    for (const set of this.live.values()) for (const a of set) a.abort();
    void this.tokens.dropAll();
  }

  answered(askId: string, payload: ApprovalPayload): void {
    this.gate.answered(askId, payload);
  }

  // ── One request ──────────────────────────────────────────────────────────

  async handle(req: IncomingMessage, res: ServerResponse, input: { machine: MachineRecord; path: string }): Promise<void> {
    const url = new URL(req.url ?? '/', 'https://router.invalid');
    const slash = input.path.indexOf('/');
    const host = (slash < 0 ? input.path : input.path.slice(0, slash)) as Ctx['host'];
    const rawPath = slash < 0 ? '/' : input.path.slice(slash);
    const row = this.cloud.machines.byMachine(input.machine.machineId);
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    const ctx: Ctx = { req, res, machine: input.machine, repo: row?.repo ?? '', branch: row?.branch ?? '', host, rawPath, query: url.search, git: host === 'github.com', binding: null, abort };
    try {
      if (!row || row.workspaceId !== input.machine.workspaceId || !row.repo) throw new Refused(403, 'this workspace has no repository');
      const segments = pathSegments(rawPath);
      if (!segments) throw new Refused(400, 'the path is not in its plain form');
      const credential = presented(req);
      if (credential !== null) {
        ctx.binding = this.cloud.router.bearers.resolvePlaceholder(credential, input.machine.machineId);
        if (!ctx.binding) throw new Refused(401, 'that is not a credential of this launch. Cloud agents reach GitHub with $GH_TOKEN, which the host swaps');
        this.track(ctx.binding.launchId, abort, res);
      }
      if (host === 'github.com') await this.gitHost(ctx, segments, url.searchParams);
      else await this.apiHost(ctx, segments);
    } catch (err) {
      req.resume();
      if (abort.signal.aborted) return void res.destroy();
      if (err instanceof Refused) return this.refuse(ctx, err.status, err.message);
      this.cloud.audit('github-failed', { machine: input.machine.machineId, workspace: input.machine.workspaceId, path: rawPath.slice(0, 200), error: (err as Error).message.slice(0, 200) });
      this.reply(ctx, 502, `GitHub could not be reached: ${(err as Error).message}`);
    }
  }

  private track(launchId: string, abort: AbortController, res: ServerResponse): void {
    const set = this.live.get(launchId) ?? new Set();
    set.add(abort);
    this.live.set(launchId, set);
    abort.signal.addEventListener('abort', () => res.destroy(), { once: true });
    res.on('close', () => {
      set.delete(abort);
      if (set.size === 0) this.live.delete(launchId);
    });
  }

  private reply(ctx: Ctx, status: number, message: string): void {
    if (ctx.res.headersSent) return void ctx.res.destroy();
    const body = ctx.git ? `Sideboard: ${message}\n` : JSON.stringify({ message: `Sideboard: ${message}` });
    ctx.res.writeHead(status, { 'content-type': ctx.git ? 'text/plain; charset=utf-8' : 'application/json', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' });
    ctx.res.end(body);
  }

  private auditRefusal(ctx: Ctx, reason: string, status: number): void {
    this.cloud.audit('github-refused', { machine: ctx.machine.machineId, workspace: ctx.machine.workspaceId, repo: ctx.repo, status, method: ctx.req.method ?? '', path: `${ctx.host}${ctx.rawPath}`.slice(0, 200), reason: reason.slice(0, 300) });
  }

  private refuse(ctx: Ctx, status: number, reason: string): void {
    this.auditRefusal(ctx, reason, status);
    this.reply(ctx, status, reason);
  }

  private onlyRepo(ctx: Ctx): Refused {
    return new Refused(403, `this workspace can write only to ${ctx.repo}`);
  }

  // ── github.com: git ──────────────────────────────────────────────────────

  private async gitHost(ctx: Ctx, segments: string[], query: URLSearchParams): Promise<void> {
    const method = ctx.req.method ?? 'GET';
    const read = method === 'GET' || method === 'HEAD';
    const git = gitRequest(method, segments, query);
    if (!git) {
      // Release downloads, archives, web pages: read anonymously, never written.
      if (!read) throw new Refused(403, 'github.com pages are read-only here; use git or the API');
      return this.forward(ctx, { origin: this.upstream.git });
    }
    const own = sameRepo(git.repo, ctx.repo);
    if (!own) {
      if (git.service === 'receive-pack' || (git.service === 'lfs' && !read)) throw this.onlyRepo(ctx);
      return this.forward(ctx, { origin: this.upstream.git });
    }
    // git sends no credential until it is asked: ask, and its helper answers with the placeholder.
    if (!ctx.binding) {
      ctx.req.resume();
      ctx.res.writeHead(401, { 'www-authenticate': 'Basic realm="GitHub"', 'content-length': 0, 'cache-control': 'no-store' });
      return void ctx.res.end();
    }
    const writes = git.service === 'receive-pack' || (git.service === 'lfs' && !read);
    const token = await this.token(ctx, writes);
    const authorization = token ? `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` : undefined;
    if (git.service === 'receive-pack' && git.phase === 'rpc') return this.push(ctx, git, authorization!);
    return this.forward(ctx, { origin: this.upstream.git, authorization, anonymousOwn: !token });
  }

  /**
   * The installation token for the workspace's repo. A read goes on without
   * one when there is none to make (a public repo still works); a write does not.
   */
  private async token(ctx: Ctx, required: boolean): Promise<string | null> {
    try {
      return await this.tokens.forRepo(ctx.repo);
    } catch (err) {
      if (required) throw new Refused(403, (err as Error).message);
      if (err instanceof NotInstalledError || /no GitHub App yet/.test((err as Error).message)) return null;
      throw err;
    }
  }

  /** `git-receive-pack`: every ref is judged before a byte reaches GitHub. */
  private async push(ctx: Ctx, git: GitRequest, authorization: string): Promise<void> {
    if (ctx.req.headers['content-encoding']) throw new Refused(415, 'a compressed push cannot be checked');
    let head = Buffer.alloc(0);
    const chunks = ctx.req[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
    let parsed = parsePushCommands(head);
    let ended = false;
    while (parsed.status === 'need-more') {
      const next = await chunks.next();
      if (next.done) {
        ended = true;
        break;
      }
      head = Buffer.concat([head, next.value]);
      if (head.length > MAX_COMMANDS) throw new Refused(413, 'too many ref updates in one push');
      parsed = parsePushCommands(head);
    }
    if (parsed.status !== 'ok') throw new Refused(400, `the push could not be read: ${parsed.status === 'bad' ? parsed.reason : 'it ended early'}`);
    const rest = async function* () {
      yield head;
      while (!ended) {
        const next = await chunks.next();
        if (next.done) return;
        yield next.value;
      }
    };
    // git's probe before a large push is a lone flush packet: no refs, nothing to judge.
    const reason = parsed.updates.length === 0 ? null : await this.judge(ctx, pushVerdict(parsed.updates));
    if (reason) {
      this.auditRefusal(ctx, reason, 200);
      // Taken in full, then each ref is reported rejected, so git says why beside it.
      for (;;) {
        const next = ended ? { done: true as const } : await chunks.next();
        if (next.done) break;
      }
      const body = pushRejection(parsed.updates, parsed.capabilities, `Sideboard: ${reason}`);
      ctx.res.writeHead(200, { 'content-type': 'application/x-git-receive-pack-result', 'content-length': body.length, 'cache-control': 'no-cache' });
      return void ctx.res.end(body);
    }
    if (parsed.updates.length > 0) this.cloud.audit('github-push', { machine: ctx.machine.machineId, workspace: ctx.machine.workspaceId, repo: git.repo, refs: parsed.updates.map((u) => u.ref).slice(0, 20) });
    return this.forward(ctx, { origin: this.upstream.git, authorization, stream: rest() });
  }

  // ── api.github.com ───────────────────────────────────────────────────────

  private async apiHost(ctx: Ctx, segments: string[]): Promise<void> {
    const method = ctx.req.method ?? 'GET';
    const named = segments[0] === 'repos' && segments.length >= 3 ? `${segments[1]}/${segments[2]}` : null;
    if (segments.length === 1 && segments[0] === 'graphql') return this.graphql(ctx);
    if (method === 'GET' || method === 'HEAD') {
      // Another repo is read as anyone reads it: no token goes with it.
      const token = ctx.binding && (!named || sameRepo(named, ctx.repo)) ? await this.token(ctx, false) : null;
      return this.forward(ctx, { origin: this.upstream.api, ...(token ? { authorization: `Bearer ${token}` } : {}), anonymousOwn: Boolean(ctx.binding && !token && named && sameRepo(named, ctx.repo)) });
    }
    if (!named || !sameRepo(named, ctx.repo)) throw named ? this.onlyRepo(ctx) : new Refused(403, `${method} /${segments[0] ?? ''} is not something a cloud agent may do`);
    if (!ctx.binding) throw new Refused(401, 'a write needs this launch’s $GH_TOKEN');
    if (ctx.req.headers['content-encoding']) throw new Refused(415, 'a compressed request cannot be checked');
    const body = json(await readBody(ctx.req, MAX_API_BODY));
    const verdict = restWriteVerdict(method, segments.slice(3), body);
    const reason = await this.judge(ctx, verdict);
    if (reason) throw new Refused(403, reason);
    const token = (await this.token(ctx, true))!;
    const send = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    // The query is dropped: nothing a write is judged by may come from it.
    const out = { origin: this.upstream.api, authorization: `Bearer ${token}`, body: send, query: '' };
    if (verdict.ok && verdict.merge) return this.merge(ctx, verdict.merge, out);
    this.cloud.audit('github-write', { machine: ctx.machine.machineId, workspace: ctx.machine.workspaceId, repo: ctx.repo, method, path: ctx.rawPath.slice(0, 200) });
    return this.forward(ctx, out);
  }

  private async graphql(ctx: Ctx): Promise<void> {
    if (ctx.req.method !== 'POST') throw new Refused(405, 'GraphQL is POST only');
    if (!ctx.binding) throw new Refused(401, 'GraphQL needs this launch’s $GH_TOKEN');
    if (ctx.req.headers['content-encoding']) throw new Refused(415, 'a compressed request cannot be checked');
    const verdict = graphqlVerdict(json(await readBody(ctx.req, MAX_GRAPHQL_BODY)));
    if (!verdict.ok) throw new Refused(403, verdict.reason);
    const reason = await this.judge(ctx, verdict);
    if (reason) throw new Refused(403, reason);
    const token = (await this.token(ctx, true))!;
    const out = { origin: this.upstream.api, authorization: `Bearer ${token}`, body: Buffer.from(JSON.stringify(verdict.body)), query: '' };
    if (verdict.merge) return this.merge(ctx, verdict.merge, out);
    if (/^\s*mutation\b/.test(verdict.body.query)) this.cloud.audit('github-write', { machine: ctx.machine.machineId, workspace: ctx.machine.workspaceId, repo: ctx.repo, method: 'POST', path: `/graphql ${verdict.fields.join(',')}`.slice(0, 200) });
    return this.forward(ctx, out);
  }

  // ── What only GitHub knows ───────────────────────────────────────────────

  /** Why a verdict may not go on: its own refusal, or a {@link Need} that does not hold. */
  private async judge(ctx: Ctx, verdict: { ok: true; needs: Need[] } | { ok: false; reason: string }): Promise<string | null> {
    if (!verdict.ok) return verdict.reason;
    if (verdict.needs.length === 0) return null;
    const token = (await this.token(ctx, true))!;
    for (const need of verdict.needs) {
      const why = await this.unmet(ctx, token, need);
      if (why) return why;
    }
    return null;
  }

  private async unmet(ctx: Ctx, token: string, need: Need): Promise<string | null> {
    if (need.kind === 'branch-write') return this.landing(ctx, token, need.branch);
    if (need.kind === 'pr-head-write') {
      const pr = await this.pull(ctx, token, need);
      if (!sameRepo(pr.headRepo, ctx.repo)) return `that pull request’s branch is in ${pr.headRepo || 'another repository'}; ${this.onlyRepo(ctx).message}`;
      return this.landing(ctx, token, pr.head);
    }
    for (let page = 1; page <= 3; page++) {
      const open = await this.api<{ number?: number; auto_merge?: unknown }[]>(token, `/repos/${ctx.repo}/pulls?state=open&per_page=100&page=${page}`);
      const armed = open.find((p) => p.auto_merge);
      if (armed) return `auto-merge is on for #${armed.number}, and this could be what it waits for. Turn it off first: gh pr merge ${armed.number} --disable-auto`;
      if (open.length < 100) return null;
    }
    return 'too many open pull requests to check for auto-merge';
  }

  /** Why writing this branch could land code nobody approved, or null. */
  private async landing(ctx: Ctx, token: string, branch: string): Promise<string | null> {
    const repo = await this.api<{ default_branch?: string }>(token, `/repos/${ctx.repo}`);
    if (!repo.default_branch) return 'GitHub did not name the default branch';
    if (branch === repo.default_branch) return `${branch} is the default branch: a cloud agent does not push, force-push or delete it. Push another branch and open a pull request`;
    const owner = ctx.repo.split('/')[0]!;
    const from = await this.api<{ number?: number; auto_merge?: unknown }[]>(token, `/repos/${ctx.repo}/pulls?state=open&per_page=100&head=${encodeURIComponent(`${owner}:${branch}`)}`);
    const armed = from.find((p) => p.auto_merge);
    if (armed) return `auto-merge is on for #${armed.number}, so a push here would merge without approval. Turn it off first: gh pr merge ${armed.number} --disable-auto`;
    if (from.length > 0 || branch === ctx.branch) return null;
    const into = await this.api<unknown[]>(token, `/repos/${ctx.repo}/pulls?state=open&per_page=1&base=${encodeURIComponent(branch)}`);
    return into.length > 0 ? `open pull requests merge into ${branch}: writing it directly would merge without approval` : null;
  }

  private async api<T>(token: string, path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
    const res = await fetch(`${this.upstream.api}${path}`, {
      method: init.method ?? 'GET',
      headers: { ...githubHeaders(`Bearer ${token}`), ...(init.body ? { 'content-type': 'application/json' } : {}) },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    // Fail closed: what cannot be checked is not forwarded.
    if (!res.ok) throw new Refused(403, `GitHub did not answer a check this needs (${res.status} for ${path.split('?')[0]})`);
    return (await res.json()) as T;
  }

  private async query<T>(token: string, query: string, variables: Record<string, unknown>): Promise<T> {
    const out = await this.api<{ data?: T; errors?: unknown[] }>(token, '/graphql', { method: 'POST', body: { query, variables } });
    if (!out.data || out.errors?.length) throw new Refused(403, 'GitHub did not answer a check this needs');
    return out.data;
  }

  private async pull(ctx: Ctx, token: string, which: { pr: number | null; prNodeId: string | null }): Promise<PullRequest> {
    let number = which.pr;
    if (number === null) {
      const data = await this.query<{ node: { number?: number; repository?: { nameWithOwner?: string } } | null }>(token, 'query($id: ID!) { node(id: $id) { ... on PullRequest { number repository { nameWithOwner } } } }', { id: which.prNodeId });
      if (!data.node?.number || !data.node.repository?.nameWithOwner) throw new Refused(403, 'that is not a pull request this workspace can see');
      if (!sameRepo(data.node.repository.nameWithOwner, ctx.repo)) throw this.onlyRepo(ctx);
      number = data.node.number;
    }
    const p = await this.api<{ number?: number; title?: string; state?: string; merged?: boolean; auto_merge?: unknown; base?: { ref?: string }; head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null } }>(token, `/repos/${ctx.repo}/pulls/${number}`);
    if (p.number !== number || !p.base?.ref || !p.head?.ref || !p.head.sha) throw new Refused(403, 'GitHub did not describe the pull request');
    return { number, title: String(p.title ?? ''), state: String(p.state ?? ''), merged: p.merged === true, base: p.base.ref, head: p.head.ref, headRepo: p.head.repo?.full_name ?? '', headSha: p.head.sha, autoMerge: Boolean(p.auto_merge) };
  }

  // ── Merges ───────────────────────────────────────────────────────────────

  private checkHead(pr: PullRequest, call: MergeCall): void {
    if (pr.merged || pr.state !== 'open') throw new Refused(403, `#${pr.number} is not open`);
    if (pr.headSha !== call.headSha) throw new Refused(409, `the head of #${pr.number} moved: it is ${pr.headSha}, not ${call.headSha}. Merge the new head, which the person approves again`);
  }

  private async merge(ctx: Ctx, call: MergeCall, out: { origin: string; authorization: string; body: Buffer; query: string }): Promise<void> {
    const binding = ctx.binding!;
    const token = out.authorization.slice('Bearer '.length);
    const pr = await this.pull(ctx, token, call);
    this.checkHead(pr, call);
    const [owner, name] = ctx.repo.split('/') as [string, string];
    const queue = await this.query<{ repository: { mergeQueue: unknown } | null }>(token, 'query($owner: String!, $name: String!, $branch: String!) { repository(owner: $owner, name: $name) { mergeQueue(branch: $branch) { id } } }', { owner, name, branch: pr.base });
    if (!queue.repository || queue.repository.mergeQueue) throw new Refused(403, `${pr.base} requires a merge queue, which merges later without a check of what was approved: the person merges this one on GitHub`);

    const ask = { repo: ctx.repo, pr: pr.number, base: pr.base, headSha: call.headSha, method: call.method, workspace: ctx.machine.workspaceId };
    const answer = await this.gate.request(
      ask,
      { title: `Merge PR #${pr.number}?`, detail: `${ctx.repo} into ${pr.base} (${call.method}) at ${call.headSha.slice(0, 7)}: ${pr.title.slice(0, 200)}` },
      ctx.abort.signal,
    );
    if (!answer.ok) {
      const why = {
        denied: 'the person denied this merge',
        'not-approved': 'nobody approved this merge in time. Run it again to ask again',
        abandoned: 'this merge is still waiting for the person’s approval',
        expired: 'the approval expired. Run it again to ask again',
        locked: 'the cloud is locked',
      }[answer.reason];
      throw new Refused(403, why);
    }
    // Right before it leaves: the launch is live, the host serves, and the PR is still the one approved.
    const admitted = this.cloud.admission('workspace-launch');
    if (this.cloud.locked || !admitted.allow || ctx.abort.signal.aborted || !this.cloud.router.bearers.active().some((b) => b.launchId === binding.launchId)) throw new Refused(403, 'this launch ended before the merge was sent');
    const now = await this.pull(ctx, token, { pr: pr.number, prNodeId: null });
    if (now.base !== pr.base) {
      this.cloud.audit('merge-approval-refused', { askId: answer.askId, repo: ctx.repo, pr: pr.number, reason: 'ask-mismatch', nonce: answer.nonce });
      throw new Refused(409, `#${pr.number} now merges into ${now.base}, not ${pr.base}, which was approved`);
    }
    this.checkHead(now, call);
    await this.beforeForward?.();
    // GitHub holds the merge to the same commit (`sha`, `expectedHeadOid`), so a later push cannot slip in.
    const { status, headers, body } = await this.fetchUpstream(ctx, out);
    let failed = status < 200 || status >= 300;
    try {
      const parsed = JSON.parse(body.toString('utf8')) as { errors?: unknown[] };
      if (parsed.errors?.length) failed = true;
    } catch {
      // Not JSON: the status decides.
    }
    if (failed) this.auditRefusal(ctx, `GitHub refused the merge of #${pr.number} (${status}): nothing was merged`, status);
    else this.cloud.audit('github-merged', { machine: ctx.machine.machineId, workspace: ctx.machine.workspaceId, repo: ctx.repo, pr: pr.number, base: pr.base, headSha: call.headSha, askId: answer.askId, nonce: answer.nonce });
    ctx.res.writeHead(status, { ...headers, 'content-length': body.length });
    ctx.res.end(body);
  }

  // ── Sending on ───────────────────────────────────────────────────────────

  private outgoingHeaders(ctx: Ctx, authorization: string | undefined): OutgoingHttpHeaders {
    const headers: OutgoingHttpHeaders = {};
    for (const name of REQUEST_HEADERS) if (ctx.req.headers[name] !== undefined) headers[name] = ctx.req.headers[name];
    headers['user-agent'] ??= 'sideboard-cloud-host';
    if (authorization) headers.authorization = authorization;
    return headers;
  }

  private open(url: string, method: string, headers: OutgoingHttpHeaders, signal: AbortSignal) {
    const target = new URL(url);
    return (target.protocol === 'http:' ? http : https).request(target, { method, headers, signal });
  }

  private responseHeaders(res: IncomingMessage): OutgoingHttpHeaders {
    return Object.fromEntries(Object.entries(res.headers).filter(([k]) => !DROPPED_RESPONSE.test(k)));
  }

  /** The whole answer, uncompressed, for a merge whose outcome the audit log records. */
  private fetchUpstream(ctx: Ctx, out: { origin: string; authorization: string; body: Buffer; query: string }): Promise<{ status: number; headers: OutgoingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const headers = { ...this.outgoingHeaders(ctx, out.authorization), 'accept-encoding': 'identity', 'content-type': 'application/json', 'content-length': out.body.length };
      // Not tied to the agent's connection: once sent, the outcome is read and recorded.
      const req = this.open(`${out.origin}${ctx.rawPath}`, ctx.req.method ?? 'POST', headers, AbortSignal.timeout(60_000));
      req.on('response', (res) => {
        readBody(res, MAX_API_BODY).then((body) => resolve({ status: res.statusCode ?? 502, headers: this.responseHeaders(res), body }), reject);
      });
      req.on('error', reject);
      req.end(out.body);
    });
  }

  /**
   * Send the request on, the path as the workspace wrote it (already checked),
   * and stream the answer back. Redirects go back unfollowed: the next request
   * is judged on its own, and no credential goes with it from here.
   */
  private forward(ctx: Ctx, to: { origin: string; authorization?: string; body?: Buffer; stream?: AsyncIterable<Buffer>; query?: string; anonymousOwn?: boolean }): Promise<void> {
    return new Promise((resolve, reject) => {
      const headers = this.outgoingHeaders(ctx, to.authorization);
      if (to.body) headers['content-length'] = to.body.length;
      else if (!to.stream && ctx.req.headers['content-length'] !== undefined) headers['content-length'] = ctx.req.headers['content-length'];
      const upstream = this.open(`${to.origin}${ctx.rawPath}${to.query ?? ctx.query}`, ctx.req.method ?? 'GET', headers, ctx.abort.signal);
      upstream.on('response', (res) => {
        const status = res.statusCode ?? 502;
        // Its own private repo, with no app to read it with: say what to do, not GitHub's "not found".
        if (to.anonymousOwn && (status === 401 || status === 403 || status === 404)) {
          res.resume();
          this.tokens.forRepo(ctx.repo).then(
            () => this.reply(ctx, status, 'GitHub refused this read'),
            (err: Error) => this.refuse(ctx, 403, err.message),
          );
          return resolve();
        }
        ctx.res.writeHead(status, this.responseHeaders(res));
        res.pipe(ctx.res);
        res.on('end', resolve);
        res.on('error', reject);
      });
      upstream.on('error', reject);
      if (to.body) upstream.end(to.body);
      else if (to.stream) {
        void (async () => {
          for await (const chunk of to.stream!) if (!upstream.write(chunk)) await new Promise((r) => upstream.once('drain', r));
          upstream.end();
        })().catch((err) => upstream.destroy(err as Error));
      } else ctx.req.pipe(upstream);
    });
  }
}
