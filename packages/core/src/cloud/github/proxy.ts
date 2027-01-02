import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from 'node:http';
import type { CloudHost } from '../host/cloud-host.js';
import type { MachineRecord } from '../host/router.js';
import { raiseCard, resolveCard } from '../host/host-journal-ops.js';
import type { ApprovalPayload } from '../approvals.js';
import type { LaunchBinding } from '../workspace/wire.js';
import { GithubIssueRoute } from './issue-route.js';
import { appView, convertManifest, GITHUB_UPSTREAM, InstallationTokens, ownerOf, Unavailable, type GithubApp, type GithubAppView, type GithubGap, type GithubUpstream, type GithubView } from './app.js';
import { hasMergeQueue, isAncestor, readPull, unmetNeed, type PullRequest, type RepoAccess } from './checks.js';
import { graphqlVerdict } from './graphql-policy.js';
import { json, MAX_API_BODY, MAX_GRAPHQL_BODY, onlyRepo, openUpstream, otherCredential, outgoingHeaders, presented, readBody, Refused, responseHeaders } from './http.js';
import { isGithubHost } from '../workspace/wire.js';
import { takeoverLimits } from '../host/machine-registry.js';
import { MergeGate } from './merge-gate.js';
import { gitRequest, pathSegments, REPO_RE, restWriteVerdict, sameRepo, type GitRequest, type MergeCall, type Need } from './policy.js';
import { readPush } from './push.js';
import { SEALED_READS_ONLY, sealedRefusal, TRIAL_READS_ONLY } from './sealed.js';
import { trialHolds } from '../host/host-prompt-automation-trial.js';
import { TAKEOVER_WAITS, takeoverGraphqlRefusal, takeoverLfsBody, takeoverPullRefusal, takeoverRefusal } from './takeover.js';

/**
 * The cloud host's GitHub proxy (docs/system/self-hosted-cloud.md §2.5, §16
 * S4). A workspace's git, API and download calls for GitHub's hosts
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

/** `write`: this launch's own attempt to change something on GitHub; its refusal has the write budget (refusal-log.ts). */
type Ctx = { req: IncomingMessage; res: ServerResponse; machine: MachineRecord; repo: string; branch: string; host: string; rawPath: string; query: string; git: boolean; binding: LaunchBinding | null; abort: AbortController; write?: boolean };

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
      (owner) => this.appFor(owner),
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
    cloud.router.mount('github', (req, res, ctx) => void this.handle(req, res, ctx));
    // The same App, tokens and limits for Sideboard's issue tools (issue-route.ts).
    new GithubIssueRoute(cloud, this);
    // A launch that ended (exit, revoke, Lock) cannot finish a request it had open.
    cloud.router.bearers.onEnd((ended) => {
      for (const b of ended) for (const a of this.live.get(b.launchId) ?? []) a.abort();
    });
  }

  // ── The apps (Settings → Cloud) ──────────────────────────────────────────

  private apps(): GithubApp[] {
    return this.cloud.locked ? [] : (this.cloud.store.vault().githubApps ?? []);
  }

  private appFor(owner: string): GithubApp | null {
    return this.apps().find((a) => a.owner.toLowerCase() === owner.toLowerCase()) ?? null;
  }

  private workspaceRepos(): string[] {
    return this.cloud.machines.all().flatMap((m) => (m.repo && m.state !== 'archived' ? [m.repo] : []));
  }

  /**
   * Ask GitHub, now, whether each repo's app is installed on it: the repos named
   * in `asked`, the workspaces' and those it last said no to. An owner or agent
   * finishing the install page is seen here, with no agent having to fail first.
   */
  async check(asked: unknown[]): Promise<GithubView> {
    const named = asked.filter((r): r is string => typeof r === 'string' && REPO_RE.test(r)).slice(0, 20);
    // In hold or locked nothing of the vault is used, so nothing is confirmed.
    if (this.cloud.locked || this.cloud.hold) return { ...this.view(named), checked: [] };
    const repos = new Map([...named, ...this.workspaceRepos(), ...this.tokens.uninstalled].map((r) => [r.toLowerCase(), r]));
    const found = await Promise.all(
      [...repos.values()].slice(0, 40).map(async (repo) => {
        const app = this.appFor(ownerOf(repo));
        // Unreachable GitHub confirms nothing; it does not mean "not installed".
        const id = app ? await this.tokens.installation(app, repo, 8000).catch(() => null) : null;
        return id === null ? null : repo;
      }),
    );
    return { ...this.view(named), checked: found.filter((r): r is string => r !== null) };
  }

  /** Each app, and the repos (the workspaces', and any `named`) that none of them reaches. */
  view(named: string[] = []): GithubView {
    const repos = [...new Map([...named, ...this.workspaceRepos()].map((r) => [r.toLowerCase(), r])).values()];
    const missing = repos.flatMap((repo): GithubGap[] => {
      const owner = ownerOf(repo);
      const app = this.appFor(owner);
      if (!app) return [{ repo, owner, reason: 'no-app' }];
      return this.tokens.uninstalled.has(repo.toLowerCase()) ? [{ repo, owner, reason: 'not-installed', installUrl: appView(app).installUrl }] : [];
    });
    return { apps: this.apps().map(appView), missing };
  }

  /** Turn a manifest `code` into an app, and keep its key here, sealed with the vault. One per owner: a new one replaces it. */
  async register(code: string): Promise<GithubAppView> {
    const app = await convertManifest(this.upstream, code, this.cloud.now());
    if (this.cloud.locked) throw new Error('locked');
    void this.tokens.dropAll();
    const others = this.apps().filter((a) => a.owner.toLowerCase() !== app.owner.toLowerCase());
    this.cloud.store.saveVault({ ...this.cloud.store.vault(), githubApps: [...others, app] });
    this.cloud.audit('github-app-registered', { app: app.appId, slug: app.slug, owner: app.owner });
    return appView(app);
  }

  /** Forget an owner's key and every token. Deleting the app itself is done on GitHub. */
  async remove(owner: string): Promise<void> {
    const app = this.appFor(owner);
    if (!app) return;
    this.cloud.store.saveVault({ ...this.cloud.store.vault(), githubApps: this.apps().filter((a) => a !== app && a.appId !== app.appId) });
    this.cloud.audit('github-app-removed', { app: app.appId, slug: app.slug, owner: app.owner });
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
    const host = slash < 0 ? input.path : input.path.slice(0, slash);
    const rawPath = slash < 0 ? '/' : input.path.slice(slash);
    const row = this.cloud.machines.byMachine(input.machine.machineId);
    const abort = new AbortController();
    res.on('close', () => {
      if (!res.writableFinished) abort.abort();
    });
    const ctx: Ctx = { req, res, machine: input.machine, repo: row?.repo ?? '', branch: row?.branch ?? '', host, rawPath, query: url.search, git: host !== 'api.github.com', binding: null, abort };
    try {
      if (!row || row.workspaceId !== input.machine.workspaceId || !row.repo) throw new Refused(403, 'this workspace has no repository');
      const segments = pathSegments(rawPath);
      if (!segments) throw new Refused(400, 'the path is not in its plain form');
      if (!/^[a-z0-9.-]+$/.test(host) || !isGithubHost(host)) throw new Refused(403, 'that is not a GitHub host');
      const other = otherCredential(req);
      if (other) throw new Refused(401, `${other} is not carried: a cloud agent reaches GitHub only with this launch’s $GH_TOKEN`);
      const credential = presented(req);
      if (credential !== null) {
        ctx.binding = this.cloud.router.bearers.resolvePlaceholder(credential, input.machine.machineId);
        if (!ctx.binding) throw new Refused(401, 'that is not a credential of this launch. Cloud agents reach GitHub with $GH_TOKEN, which the host swaps (an env file that sets GH_TOKEN or GITHUB_TOKEN overrides it)');
        this.track(ctx.binding.launchId, abort, res);
      }
      const asked = { method: req.method ?? 'GET', host, segments, git: gitRequest(req.method ?? 'GET', segments, url.searchParams), repo: row.repo };
      const only = this.readsOnly(ctx);
      const held = (only ? sealedRefusal({ ...asked, ...only }) : null) ?? (this.takenOver(ctx) ? takeoverRefusal(asked) : null);
      if (held) {
        ctx.write = Boolean(ctx.binding);
        throw new Refused(403, held);
      }
      if (host === 'github.com') await this.gitHost(ctx, segments, url.searchParams);
      else if (host === 'api.github.com') await this.apiHost(ctx, segments);
      else await this.otherHost(ctx, segments);
    } catch (err) {
      req.resume();
      if (abort.signal.aborted) return void res.destroy();
      if (err instanceof Refused) return this.refuse(ctx, err.status, err.message);
      this.cloud.audit('github-failed', { machine: input.machine.machineId, workspace: input.machine.workspaceId, path: rawPath.slice(0, 200), error: (err as Error).message.slice(0, 200) });
      this.reply(ctx, 502, `GitHub could not be reached: ${(err as Error).message}`);
    }
  }

  /** A sealed prompt run's workspace, for as long as it lives; and any while a trial run goes there, which writes nothing. */
  private readsOnly({ machine }: Ctx): { why: string; anyRepo: boolean } | null {
    if (this.cloud.machines.byWorkspace(machine.workspaceId)?.promptAutomation?.sealed) return { why: SEALED_READS_ONLY, anyRepo: false };
    return trialHolds(this.cloud, machine.workspaceId) ? { why: TRIAL_READS_ONLY, anyRepo: true } : null;
  }

  /** Read from the row each time: it can change while a request is open. */
  private takenOver(ctx: Ctx): boolean {
    return takeoverLimits(this.cloud.machines.byWorkspace(ctx.machine.workspaceId));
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
    this.cloud.router.refusals.record(ctx.machine.machineId, 'github-refused', { machine: ctx.machine.machineId, workspace: ctx.machine.workspaceId, repo: ctx.repo, status, method: ctx.req.method ?? '', path: `${ctx.host}${ctx.rawPath}`.slice(0, 200), reason: reason.slice(0, 300) }, {
      write: ctx.write === true,
      target: `${ctx.req.method ?? ''} ${ctx.host}${ctx.rawPath}`.slice(0, 200),
    });
  }

  private refuse(ctx: Ctx, status: number, reason: string): void {
    this.auditRefusal(ctx, reason, status);
    this.reply(ctx, status, reason);
  }

  // ── github.com: git ──────────────────────────────────────────────────────

  private async gitHost(ctx: Ctx, segments: string[], query: URLSearchParams): Promise<void> {
    const method = ctx.req.method ?? 'GET';
    const read = method === 'GET' || method === 'HEAD';
    const git = gitRequest(method, segments, query);
    // A push (its ref discovery too) or an LFS write. An LFS batch is how downloads start, so it is a read here.
    ctx.write = Boolean(ctx.binding && git && (git.service === 'receive-pack' || (git.service === 'lfs' && !read && segments.at(-1) !== 'batch')));
    if (!git) {
      // Release downloads, archives, web pages: read anonymously, never written.
      if (!read) throw new Refused(403, 'github.com pages are read-only here; use git or the API');
      return this.forward(ctx, { origin: this.upstream.git });
    }
    const own = sameRepo(git.repo, ctx.repo);
    if (!own) {
      if (git.service === 'receive-pack' || (git.service === 'lfs' && !read)) throw onlyRepo(ctx.repo);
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
    if (git.service === 'lfs' && !read && this.takenOver(ctx)) return this.forward(ctx, { origin: this.upstream.git, authorization, body: await takeoverLfsBody(ctx.req, segments) });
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
      if (err instanceof Unavailable) return null;
      throw err;
    }
  }

  /** `git-receive-pack`: every ref is judged before a byte reaches GitHub. */
  private async push(ctx: Ctx, git: GitRequest, authorization: string): Promise<void> {
    const read = await readPush(ctx.req, {
      judge: (verdict) => this.judge(ctx, verdict),
      takenOver: () => this.takenOver(ctx),
      isAncestor: async (base, head) => isAncestor(this.access(ctx, (await this.token(ctx, true))!), base, head),
    });
    if (read.reason !== null) {
      this.auditRefusal(ctx, read.reason, 200);
      ctx.res.writeHead(200, { 'content-type': 'application/x-git-receive-pack-result', 'content-length': read.answer.length, 'cache-control': 'no-cache' });
      return void ctx.res.end(read.answer);
    }
    if (read.updates.length > 0) this.cloud.audit('github-push', { machine: ctx.machine.machineId, workspace: ctx.machine.workspaceId, repo: git.repo, refs: read.updates.map((u) => u.ref).slice(0, 20) });
    return this.forward(ctx, { origin: this.upstream.git, authorization, body: read.body, stream: read.stream });
  }

  // ── GitHub's other hosts ─────────────────────────────────────────────────

  /** codeload, raw files, release downloads and GitHub's other names: read, never written. */
  private async otherHost(ctx: Ctx, segments: string[]): Promise<void> {
    const method = ctx.req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') throw new Refused(403, `${ctx.host} is read-only here`);
    // The workspace repo's own raw files and archives, when the launch asks for them as itself.
    const own = Boolean(ctx.binding) && ['raw.githubusercontent.com', 'codeload.github.com'].includes(ctx.host) && sameRepo(`${segments[0]}/${segments[1]}`, ctx.repo);
    const token = own ? await this.token(ctx, false) : null;
    return this.forward(ctx, { origin: this.upstream.other(ctx.host), ...(token ? { authorization: `token ${token}` } : {}), anonymousOwn: own && !token });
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
    ctx.write = Boolean(ctx.binding);
    if (!named || !sameRepo(named, ctx.repo)) throw named ? onlyRepo(ctx.repo) : new Refused(403, `${method} /${segments[0] ?? ''} is not something a cloud agent may do`);
    if (!ctx.binding) throw new Refused(401, 'a write needs this launch’s $GH_TOKEN');
    if (ctx.req.headers['content-encoding']) throw new Refused(415, 'a compressed request cannot be checked');
    const body = json(await readBody(ctx.req, MAX_API_BODY));
    const held = this.takenOver(ctx) ? takeoverPullRefusal(body) : null;
    if (held) throw new Refused(403, held);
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
    const body = json(await readBody(ctx.req, MAX_GRAPHQL_BODY));
    // A query is a read; only a mutation is a write.
    const text = (body as { query?: unknown } | undefined)?.query;
    ctx.write = typeof text === 'string' && /^\s*mutation\b/.test(text);
    const verdict = graphqlVerdict(body);
    if (!verdict.ok) throw new Refused(403, verdict.reason);
    // As parsed, never by how the text begins.
    ctx.write = verdict.operation === 'mutation';
    const only = this.readsOnly(ctx);
    if (only && ctx.write) throw new Refused(403, only.why);
    const held = this.takenOver(ctx) ? takeoverGraphqlRefusal(verdict) : null;
    if (held) throw new Refused(403, held);
    const reason = await this.judge(ctx, verdict);
    if (reason) throw new Refused(403, reason);
    const token = (await this.token(ctx, true))!;
    const out = { origin: this.upstream.api, authorization: `Bearer ${token}`, body: Buffer.from(JSON.stringify(verdict.body)), query: '' };
    if (verdict.merge) return this.merge(ctx, verdict.merge, out);
    if (ctx.write) this.cloud.audit('github-write', { machine: ctx.machine.machineId, workspace: ctx.machine.workspaceId, repo: ctx.repo, method: 'POST', path: `/graphql ${verdict.fields.join(',')}`.slice(0, 200) });
    return this.forward(ctx, out);
  }

  private access(ctx: Ctx, token: string): RepoAccess {
    return { api: this.upstream.api, repo: ctx.repo, branch: ctx.branch, token };
  }

  /** Why a verdict may not go on: its own refusal, or a {@link Need} that does not hold. */
  private async judge(ctx: Ctx, verdict: { ok: true; needs: Need[] } | { ok: false; reason: string }): Promise<string | null> {
    if (!verdict.ok) return verdict.reason;
    if (verdict.needs.length === 0) return null;
    const at = this.access(ctx, (await this.token(ctx, true))!);
    for (const need of verdict.needs) {
      const why = await unmetNeed(at, need);
      if (why) return why;
    }
    return null;
  }

  // ── Merges ───────────────────────────────────────────────────────────────

  private checkHead(pr: PullRequest, call: MergeCall): void {
    if (pr.merged || pr.state !== 'open') throw new Refused(403, `#${pr.number} is not open`);
    if (pr.headSha !== call.headSha) throw new Refused(409, `the head of #${pr.number} moved: it is ${pr.headSha}, not ${call.headSha}. Merge the new head, which the person approves again`);
  }

  private async merge(ctx: Ctx, call: MergeCall, out: { origin: string; authorization: string; body: Buffer; query: string }): Promise<void> {
    const binding = ctx.binding!;
    const at = this.access(ctx, out.authorization.slice('Bearer '.length));
    const pr = await readPull(at, call);
    this.checkHead(pr, call);
    if (await hasMergeQueue(at, pr.base)) throw new Refused(403, `${pr.base} requires a merge queue, which merges later without a check of what was approved: the person merges this one on GitHub`);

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
    const now = await readPull(at, { pr: pr.number, prNodeId: null });
    if (now.base !== pr.base) {
      this.cloud.audit('merge-approval-refused', { askId: answer.askId, repo: ctx.repo, pr: pr.number, reason: 'ask-mismatch', nonce: answer.nonce });
      throw new Refused(409, `#${pr.number} now merges into ${now.base}, not ${pr.base}, which was approved`);
    }
    this.checkHead(now, call);
    await this.beforeForward?.();
    // A merge asked for before the cloud took over does not go out after it.
    if (this.takenOver(ctx)) throw new Refused(403, TAKEOVER_WAITS);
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

  /** The whole answer, uncompressed, for a merge whose outcome the audit log records. */
  private fetchUpstream(ctx: Ctx, out: { origin: string; authorization: string; body: Buffer; query: string }): Promise<{ status: number; headers: OutgoingHttpHeaders; body: Buffer }> {
    return new Promise((resolve, reject) => {
      const headers = { ...outgoingHeaders(ctx.req, out.authorization), 'accept-encoding': 'identity', 'content-type': 'application/json', 'content-length': out.body.length };
      // Not tied to the agent's connection: once sent, the outcome is read and recorded.
      const req = openUpstream(`${out.origin}${ctx.rawPath}`, ctx.req.method ?? 'POST', headers, AbortSignal.timeout(60_000));
      req.on('response', (res) => {
        readBody(res, MAX_API_BODY).then((body) => resolve({ status: res.statusCode ?? 502, headers: responseHeaders(res), body }), reject);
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
      const headers = outgoingHeaders(ctx.req, to.authorization);
      if (to.body) headers['content-length'] = to.body.length;
      else if (!to.stream && ctx.req.headers['content-length'] !== undefined) headers['content-length'] = ctx.req.headers['content-length'];
      const upstream = openUpstream(`${to.origin}${ctx.rawPath}${to.query ?? ctx.query}`, ctx.req.method ?? 'GET', headers, ctx.abort.signal);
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
        ctx.res.writeHead(status, responseHeaders(res));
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
