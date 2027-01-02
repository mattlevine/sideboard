/**
 * `POST /v1/github-issues` on 8791 (docs/system/self-hosted-cloud.md "GitHub
 * issue tools"): one issue tool call from a workspace, for one live launch.
 * The host reads what the launch may do from its own row, calls GitHub with the
 * App's one-repository token, and audits. Nothing the workspace says decides
 * the repository or the limits, and no token or placeholder goes back to it.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import { isGitHubIssueAttachmentUrl } from '../../integrations/github-issue-attachments.js';
import { assertNotHtml, filenameFromContentDisposition, filenameFromUrl, ISSUE_ATTACHMENT_MAX_BYTES } from '../../integrations/issue-attachments.js';
import { GITHUB_ISSUE_TOOL_SPECS, type GithubIssueToolName } from '../../mcp/github-tool-specs.js';
import { TokenBuckets } from '../../mcp/http/rate-limit.js';
import type { CloudHost } from '../host/cloud-host.js';
import { trialHolds } from '../host/host-prompt-automation-trial.js';
import { takeoverLimits } from '../host/machine-registry.js';
import type { MachineRecord } from '../host/router.js';
import { ATTACHMENT_NAME_HEADER, ATTACHMENT_TYPE_HEADER, MAX_ISSUE_REQUEST, type GithubIssueReply, type LaunchBinding } from '../workspace/wire.js';
import { githubHeaders, Unavailable, USER_AGENT } from './app.js';
import { json, readBody, Refused } from './http.js';
import { PROJECTS_ARE_MAC_ONLY, runIssueTool, type IssueGithub } from './issues.js';
import { pathSegments, restWriteVerdict, sameRepo } from './policy.js';
import type { GithubProxy } from './proxy.js';
import { SEALED_READS_ONLY, sealedRefusal, TRIAL_READS_ONLY } from './sealed.js';
import { TAKEOVER_WAITS } from './takeover.js';

export const AUTOMATION_READS_ONLY = 'a scheduled automation only reads issues';

/** One machine's budget, over all its launches: every call, and of those the ones that change something. */
export const ISSUE_CALLS_PER_MINUTE = 60;
export const ISSUE_WRITES_PER_MINUTE = 20;

const WRITES: ReadonlySet<string> = new Set<GithubIssueToolName>(['github_comment', 'github_update_issue', 'github_create_issue']);
const MAX_RESPONSE = 12 * 1024 * 1024;
const MAX_REDIRECTS = 3;
/** Where GitHub sends an attachment on from its own address: its file hosts and its storage buckets. */
const STORAGE_HOST = /^([a-z0-9-]+\.githubusercontent\.com|github-production-[a-z0-9-]+\.s3\.amazonaws\.com|github\.com)$/;

type Call = { machine: MachineRecord; binding: LaunchBinding; repo: string; abort: AbortController; tool: string; write: boolean };

export class GithubIssueRoute {
  private readonly calls = new TokenBuckets(ISSUE_CALLS_PER_MINUTE, ISSUE_CALLS_PER_MINUTE);
  private readonly writes = new TokenBuckets(ISSUE_WRITES_PER_MINUTE, ISSUE_WRITES_PER_MINUTE);
  private readonly live = new Map<string, Set<AbortController>>();
  /** App owners known to be a user's account, or an organization's. */
  private readonly ownerTypes = new Map<string, string>();

  constructor(
    private readonly cloud: CloudHost,
    private readonly github: GithubProxy,
  ) {
    cloud.router.mount('githubIssues', (req, res, ctx) => void this.handle(req, res, ctx));
    // A launch that ended (exit, revoke, Lock) cannot finish a call it had open.
    cloud.router.bearers.onEnd((ended) => {
      for (const b of ended) for (const a of this.live.get(b.launchId) ?? []) a.abort();
    });
  }

  /**
   * Why this workspace may change no issue now, or null. Never wider than what
   * its launch may already do to issues through git and the API (sealed.ts,
   * takeover.ts): read from the row each time, which can change during a call.
   */
  private readsOnly(workspaceId: string): string | null {
    const row = this.cloud.machines.byWorkspace(workspaceId);
    if (!row) return 'this workspace has no repository';
    if (row.promptAutomation?.sealed) return SEALED_READS_ONLY;
    if (trialHolds(this.cloud, workspaceId)) return TRIAL_READS_ONLY;
    if (!takeoverLimits(row)) return null;
    return row.promptAutomation ? AUTOMATION_READS_ONLY : TAKEOVER_WAITS;
  }

  async handle(req: IncomingMessage, res: ServerResponse, input: { machine: MachineRecord; binding: LaunchBinding }): Promise<void> {
    const { machine, binding } = input;
    const row = this.cloud.machines.byMachine(machine.machineId);
    const call: Call = { machine, binding, repo: row?.repo ?? '', abort: new AbortController(), tool: '', write: false };
    const set = this.live.get(binding.launchId) ?? new Set();
    this.live.set(binding.launchId, set.add(call.abort));
    res.on('close', () => {
      if (!res.writableFinished) call.abort.abort();
      set.delete(call.abort);
      if (set.size === 0) this.live.delete(binding.launchId);
    });
    try {
      if (!row || row.workspaceId !== machine.workspaceId || !row.repo) throw new Refused(403, 'this workspace has no repository');
      this.take(this.calls, machine.machineId, 'issue calls');
      const body = json(await readBody(req, MAX_ISSUE_REQUEST)) as { tool?: unknown; args?: unknown } | undefined;
      const tool = typeof body?.tool === 'string' ? body.tool : '';
      if (!Object.hasOwn(GITHUB_ISSUE_TOOL_SPECS, tool)) throw new Refused(404, `${tool.slice(0, 60) || 'that'} is not served here`);
      call.tool = tool;
      call.write = WRITES.has(tool);
      if (tool === 'github_list_projects') throw new Refused(403, PROJECTS_ARE_MAC_ONLY);
      const parsed = z.object(GITHUB_ISSUE_TOOL_SPECS[tool as GithubIssueToolName].inputSchema as z.ZodRawShape).safeParse(body!.args ?? {});
      if (!parsed.success) throw new Refused(400, `${tool}: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ').slice(0, 300)}`);
      if (call.write) {
        const why = this.readsOnly(machine.workspaceId);
        if (why) throw new Refused(403, why);
        this.take(this.writes, machine.machineId, 'issue changes');
      }
      this.cloud.audit('github-issue', { machine: machine.machineId, workspace: machine.workspaceId, repo: call.repo, tool });
      const args = parsed.data as Record<string, unknown>;
      if (tool === 'github_download_attachment') return await this.attachment(call, String(args.url), res);
      this.reply(res, 200, { result: await runIssueTool(this.access(call), tool, args) });
    } catch (err) {
      req.resume();
      if (call.abort.signal.aborted) return void res.destroy();
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof Refused) {
        this.refused(call, err.status, message);
        return this.reply(res, err.status, { error: message });
      }
      this.cloud.audit('github-failed', { machine: machine.machineId, workspace: machine.workspaceId, path: call.tool, error: message.slice(0, 200) });
      this.reply(res, 502, { error: message });
    }
  }

  private take(bucket: TokenBuckets, key: string, what: string): void {
    const wait = bucket.take(key, this.cloud.now());
    if (wait > 0) throw new Refused(429, `too many ${what} from this workspace: wait ${wait}s`);
  }

  private refused(call: Call, status: number, reason: string): void {
    const { machineId, workspaceId } = call.machine;
    this.cloud.router.refusals.record(machineId, 'github-refused', { machine: machineId, workspace: workspaceId, repo: call.repo, status, method: call.tool || 'issue tool', path: call.repo, reason: reason.slice(0, 300) }, { write: call.write, target: call.tool });
  }

  private reply(res: ServerResponse, status: number, body: GithubIssueReply): void {
    if (res.headersSent) return void res.destroy();
    const text = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
    res.end(text);
  }

  /** The repository's token. A read of a public repository goes on without one, as through the proxy. */
  private async token(call: Call, required: boolean): Promise<string | null> {
    try {
      return await this.github.tokens.forRepo(call.repo);
    } catch (err) {
      if (!required && err instanceof Unavailable) return null;
      throw new Refused(403, (err as Error).message);
    }
  }

  private signal(call: Call, ms: number): AbortSignal {
    return AbortSignal.any([call.abort.signal, AbortSignal.timeout(ms)]);
  }

  /** One request to GitHub's API. `path`: from the API root, built by issues.ts. */
  private async api(call: Call, method: 'GET' | 'POST' | 'PATCH', path: string, token: string | null, body?: unknown): Promise<unknown> {
    const { authorization, ...bare } = githubHeaders(`Bearer ${token}`);
    const res = await fetch(`${this.github.upstream.api}/${path}`, {
      method,
      headers: { ...bare, ...(token ? { authorization: authorization! } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      redirect: 'manual',
      signal: this.signal(call, 20_000),
    });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of res.body ?? []) {
      size += chunk.length;
      if (size > MAX_RESPONSE) throw new Error('GitHub’s answer is too large to carry');
      chunks.push(Buffer.from(chunk));
    }
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      if (res.ok) throw new Error('GitHub’s answer was not JSON');
    }
    if (res.ok) return parsed;
    // Its own private repository with no App to read it: say what to do, not GitHub's "not found".
    if (!token && [401, 403, 404].includes(res.status)) await this.token(call, true);
    const said = parsed as { message?: string; errors?: { message?: string; field?: string; code?: string }[] } | null;
    const why = [said?.message, ...(Array.isArray(said?.errors) ? said!.errors.map((e) => e.message ?? `${e.field} ${e.code}`) : [])].filter(Boolean).join('; ');
    throw new Error(`GitHub ${method} /${path.split('?')[0]}: ${why || 'failed'} (${res.status})`);
  }

  private access(call: Call): IssueGithub {
    const repo = call.repo;
    const get = async (path: string) => this.api(call, 'GET', path, await this.token(call, false));
    return {
      repo,
      get,
      write: async (method, tail, body) => {
        // The proxy's own policy: a tool can send nothing `gh` or curl could not.
        const verdict = restWriteVerdict(method, tail, body);
        if (!verdict.ok) throw new Refused(403, verdict.reason);
        if (verdict.needs.length > 0 || verdict.merge) throw new Refused(403, 'that change needs checks the issue tools do not make');
        const token = (await this.token(call, true))!;
        // Right before it leaves: a call made before a Lock or a takeover does not go out after it.
        const why = this.readsOnly(call.machine.workspaceId);
        if (why) throw new Refused(403, why);
        const admitted = this.cloud.admission('workspace-launch');
        if (this.cloud.locked || !admitted.allow || call.abort.signal.aborted || !this.cloud.router.bearers.active().some((b) => b.launchId === call.binding.launchId)) throw new Refused(403, 'this launch ended before the change was sent');
        const path = `repos/${repo}/${tail.join('/')}`;
        this.cloud.audit('github-write', { machine: call.machine.machineId, workspace: call.machine.workspaceId, repo, method, path: `/${path}`.slice(0, 200), tool: call.tool });
        return this.api(call, method, path, token, body);
      },
      viewer: () => this.viewer(repo, get),
    };
  }

  /**
   * "me": a private App belonging to a user's account is that user's own, so
   * its owner is the person. The repository's owner first; otherwise the one
   * such App. An organization's App names nobody.
   */
  private async viewer(repo: string, get: (path: string) => Promise<unknown>): Promise<string | null> {
    const owners = this.github.view().apps.map((a) => a.owner);
    const users: string[] = [];
    for (const owner of owners) {
      let type = this.ownerTypes.get(owner);
      if (!type) {
        type = String(((await get(`users/${encodeURIComponent(owner)}`)) as { type?: unknown } | null)?.type ?? '');
        this.ownerTypes.set(owner, type);
      }
      if (type === 'User') users.push(owner);
    }
    const repoOwner = repo.split('/')[0]!.toLowerCase();
    return users.find((u) => u.toLowerCase() === repoOwner) ?? (users.length === 1 ? users[0]! : null);
  }

  /**
   * Fetch one attachment and stream it to the workspace. The token goes to
   * github.com and the repository's own raw files only, never on to where
   * GitHub redirects.
   */
  private async attachment(call: Call, asked: string, res: ServerResponse): Promise<void> {
    let url: URL;
    try {
      url = new URL(asked.trim());
    } catch {
      throw new Refused(400, 'that is not a URL');
    }
    if (url.protocol !== 'https:' || url.port || url.username || url.password || !isGitHubIssueAttachmentUrl(url.href) || !STORAGE_HOST.test(url.hostname)) {
      throw new Refused(403, 'GitHub attachment URL must be github.com/user-attachments/… or githubusercontent.com');
    }
    // A sealed run reads what its launch may read through the proxy, and no more.
    const why = this.readsOnly(call.machine.workspaceId);
    if (why === SEALED_READS_ONLY || why === TRIAL_READS_ONLY) {
      const segments = pathSegments(url.pathname);
      if (!segments || sealedRefusal({ method: 'GET', host: url.hostname, segments, git: null, repo: call.repo, anyRepo: why === TRIAL_READS_ONLY })) {
        throw new Refused(403, `${why}: it reads only its own repository’s files, so it cannot download this attachment`);
      }
    }
    const token = await this.token(call, false);
    const signal = this.signal(call, 60_000);
    let got: Response;
    let at = url;
    for (let hop = 0; ; hop++) {
      const own = at.hostname === 'raw.githubusercontent.com' && sameRepo(at.pathname.split('/').slice(1, 3).join('/'), call.repo);
      const origin = at.hostname === 'github.com' ? this.github.upstream.git : this.github.upstream.other(at.hostname);
      got = await fetch(`${origin}${at.pathname}${at.search}`, {
        headers: { accept: '*/*', 'user-agent': USER_AGENT, ...(token && (at.hostname === 'github.com' || own) ? { authorization: `token ${token}` } : {}) },
        redirect: 'manual',
        signal,
      });
      const next = got.status >= 300 && got.status < 400 ? got.headers.get('location') : null;
      if (next === null) break;
      await got.body?.cancel();
      at = new URL(next, at);
      if (hop >= MAX_REDIRECTS || at.protocol !== 'https:' || !STORAGE_HOST.test(at.hostname)) throw new Error('GitHub sent this attachment somewhere that is not one of its file hosts');
    }
    if (!got.ok) {
      await got.body?.cancel();
      const hint = [401, 403, 404].includes(got.status)
        ? ' GitHub generally serves a private repository’s attachments only to a signed-in browser, so the cloud may not be able to fetch it at all: open it on your Mac, or ask your person to paste it.'
        : '';
      throw new Error(`GitHub did not give this file to your cloud host’s GitHub App token (${got.status}), so nothing was downloaded.${hint}`);
    }
    const type = got.headers.get('content-type') ?? '';
    // Never the signed address it was redirected to: that one carries its own key.
    assertNotHtml(type, asked);
    const tooBig = `the attachment is over ${ISSUE_ATTACHMENT_MAX_BYTES} bytes`;
    const length = Number(got.headers.get('content-length') ?? Number.NaN);
    if (length > ISSUE_ATTACHMENT_MAX_BYTES) {
      await got.body?.cancel();
      throw new Error(tooBig);
    }
    const name = filenameFromContentDisposition(got.headers.get('content-disposition')) || filenameFromUrl(url.href);
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store', [ATTACHMENT_TYPE_HEADER]: type.slice(0, 100), [ATTACHMENT_NAME_HEADER]: encodeURIComponent(name.slice(0, 120)) });
    let size = 0;
    for await (const chunk of got.body ?? []) {
      size += chunk.length;
      // The headers have gone: the broken connection is what the workspace hears.
      if (size > ISSUE_ATTACHMENT_MAX_BYTES) return void res.destroy();
      if (!res.write(chunk)) await new Promise<void>((r) => res.once('drain', r).once('close', r));
      if (res.destroyed) return;
    }
    res.end();
  }
}
