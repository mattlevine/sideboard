import { createHash, randomBytes } from 'node:crypto';
import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import { automationsListed } from '../automation/sandbox.js';
import { type AutomationBundle, type AutomationGrant, type AutomationQuery } from '../automation/types.js';
import { readBody, Refused } from '../github/http.js';
import { hostName, PLACEHOLDER_PREFIX, ROUTES, WORKSPACE_PATHS } from '../workspace/wire.js';
import { vendorTrustEnv } from '../workspace/automation-intercept.js';
import { hostListsOf } from './host-options.js';
import { AUTOMATION_KEY_NAMES, VENDORS, vendorOfKey, type AutomationVendor } from './automation-rules.js';
import type { Upstream, Verdict } from './automation-verdict.js';
import type { CloudHost } from './cloud-host.js';
import type { MachineRecord } from './router.js';

/**
 * An automation's keys stay on the cloud host (docs/system/cloud-automations-keys.md).
 * A run is opened here; its machine gets placeholders, and each request its
 * egress proxy carries to `/inject/<vendor host>/…` is judged, counted and, if
 * it passes, sent on with the real key. Whatever is not known to be allowed is
 * refused, and every refusal is audited and reported with the run.
 */

/** Where key values are read, one request at a time, so a removed key stops at once (slice 4's store). */
export interface AutomationKeys {
  keyValue(automationId: string, name: string): string | null | undefined | Promise<string | null | undefined>;
}

export type AutomationUpstream = Record<AutomationVendor, string>;
export const VENDOR_UPSTREAM: AutomationUpstream = { supabase: `https://${VENDORS.supabase.host}`, vercel: `https://${VENDORS.vercel.host}` };

export type AutomationDeps = { keys: AutomationKeys; /** Tests: a fake vendor. */ upstream?: AutomationUpstream };

export type AutomationRunReport = {
  /** What the host or a vendor's key check refused. Not empty: the run does not count. */
  refused: string[];
  /** The queries sent on, in order: what a test run records. */
  queries: AutomationQuery[];
};

export type AutomationRun = {
  /** For the command: a placeholder under each key name, and what makes it trust the proxy. */
  env: Record<string, string>;
  /** End the run: its placeholders stop working, and anything still going is cut. */
  close(): AutomationRunReport;
};

type Run = {
  grant: AutomationGrant;
  /** Null in record mode. */
  pinned: Set<string> | null;
  placeholders: string[];
  machine: string | null;
  requests: number;
  expiresAt: number;
  refused: string[];
  queries: AutomationQuery[];
  live: Map<AbortController, string>;
  report: AutomationRunReport | null;
};

type Held = { run: Run; vendor: AutomationVendor };

/** A cloud run's limit for one attempt; two attempts and some room is how long its placeholders live. */
const MAX_TIMEOUT_MINUTES = 10;
export const MAX_REQUEST_BODY = 256 * 1024;
const MAX_ANSWER = 16 * 1024 * 1024;
const UPSTREAM_MS = 120_000;
const MAX_REFUSED = 100;
/** What a bearer token may hold. Anything else (a pasted line break, say) cannot be put in a header. */
export const SENDABLE_KEY = /^[\x21-\x7e]+$/;

const hash = (value: string) => createHash('sha256').update(value).digest('base64url');
const pinKey = (q: AutomationQuery) => JSON.stringify([q.kind, q.project, q.text]);

/** The host says it runs automations; until it does, no route here answers. */
export function hostListsAutomations(host: CloudHost): boolean {
  return automationsListed(hostListsOf(host.opts));
}

class AutomationRuns {
  private readonly open = new Set<Run>();
  private readonly placeholders = new Map<string, Held>();
  /** Which automation each machine last ran, so a stray request is counted against it and no other. */
  private readonly ran = new Map<string, string>();

  constructor(
    private readonly host: CloudHost,
    readonly deps: AutomationDeps,
  ) {
    host.router.mount('automation', (req, res, ctx) => void this.handle(req, res, ctx));
  }

  start(bundle: AutomationBundle, queries: AutomationQuery[] | 'record', machineId: string | null): AutomationRun {
    const { grant } = bundle;
    const max = grant.limits.maxRequestsPerRun;
    if (!Number.isSafeInteger(max) || max < 1) throw new Error('this automation approves no requests');
    const unknown = grant.keyNames.find((name) => !vendorOfKey(name));
    if (unknown) throw new Error(`the cloud host has no rules for the key ${unknown}; a cloud run can use ${AUTOMATION_KEY_NAMES.join(' and ')}`);
    // A variable goes into the sandbox as it is, so one under a key's name would be a key there.
    const plain = Object.keys(grant.variables).find((name) => vendorOfKey(name) || grant.keyNames.includes(name));
    if (plain) throw new Error(`${plain} is a key: add it as one, not as a variable`);
    const minutes = grant.timeoutMinutes > 0 ? Math.min(grant.timeoutMinutes, MAX_TIMEOUT_MINUTES) : MAX_TIMEOUT_MINUTES;
    const run: Run = {
      grant,
      pinned: queries === 'record' ? null : new Set(queries.map(pinKey)),
      placeholders: [],
      machine: machineId,
      requests: 0,
      expiresAt: this.host.now() + (2 * minutes + 5) * 60_000,
      refused: [],
      queries: [],
      live: new Map(),
      report: null,
    };
    const env: Record<string, string> = {};
    for (const name of grant.keyNames) {
      // Word characters only: the Vercel CLI rejects a token with anything else.
      const value = `${PLACEHOLDER_PREFIX}${randomBytes(24).toString('hex')}`;
      env[name] = value;
      const key = hash(value);
      run.placeholders.push(key);
      this.placeholders.set(key, { run, vendor: vendorOfKey(name)! });
    }
    this.open.add(run);
    if (machineId) this.ran.set(machineId, grant.id);
    return {
      env: { ...env, ...vendorTrustEnv({ bundle: WORKSPACE_PATHS.vendorCaBundle, extra: WORKSPACE_PATHS.vendorCaExtra }) },
      close: () => this.close(run),
    };
  }

  private close(run: Run): AutomationRunReport {
    if (run.report) return run.report;
    for (const [abort, what] of run.live) {
      this.mark(run, what, 'still going when the run ended');
      abort.abort();
    }
    for (const key of run.placeholders) this.placeholders.delete(key);
    this.open.delete(run);
    run.report = { refused: [...run.refused], queries: [...run.queries] };
    this.host.audit('automation-run', { automation: run.grant.id, machine: run.machine, test: run.pinned === null, requests: run.requests, queries: run.queries.length, refused: run.refused.length });
    return run.report;
  }

  private mark(run: Run, what: string, reason: string): void {
    if (run.report || run.refused.length >= MAX_REFUSED) return;
    run.refused.push(`${what}: ${reason}`.slice(0, 300));
  }

  /** The runs a request with no run's placeholder counts against: never none while one could have sent it. */
  private blamed(machineId: string): Run[] {
    const all = [...this.open];
    const here = all.filter((r) => r.machine === machineId);
    if (here.length > 0) return here;
    const last = this.ran.get(machineId);
    return last ? all.filter((r) => r.grant.id === last) : all.filter((r) => r.machine === null);
  }

  /** A test run passes only when every request was answered, so one the script dropped is listed. */
  private gaveUp(run: Run | undefined, what: string, res: ServerResponse): void {
    if (run && !run.pinned) this.mark(run, what, 'the script gave up before the answer');
    res.destroy();
  }

  async handle(req: IncomingMessage, res: ServerResponse, input: { machine: MachineRecord; path: string }): Promise<void> {
    const { machineId } = input.machine;
    const slash = input.path.indexOf('/');
    const hostname = hostName(slash < 0 ? input.path : input.path.slice(0, slash));
    const path = slash < 0 ? '/' : input.path.slice(slash);
    const method = req.method ?? 'GET';
    const what = `${method} ${hostname}${path}`.slice(0, 200);
    const credential = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization?.trim() ?? '')?.[1];
    const held = credential ? this.placeholders.get(hash(credential)) : undefined;
    const run = held?.run;

    const note = (status: number, reason: string) => {
      for (const r of run ? [run] : this.blamed(machineId)) this.mark(r, what, reason);
      this.host.router.refusals.record(machineId, 'automation-refused', { machine: machineId, automation: run?.grant.id ?? null, status, path: what, reason: reason.slice(0, 300) }, { target: what });
    };
    const deny = (status: number, reason: string) => {
      req.resume();
      note(status, reason);
      reply(res, status, reason);
    };

    const abort = new AbortController();
    // A closed run cuts what it had open.
    abort.signal.addEventListener('abort', () => res.destroy(), { once: true });
    let sent = false;
    try {
      if (!hostListsAutomations(this.host)) return deny(503, 'this host does not run automations');
      if (this.host.locked) return deny(403, 'the cloud is locked');
      const admitted = this.host.admission('workspace-launch');
      if (!admitted.allow) return deny(503, admitted.reason);
      const row = this.host.machines.byMachine(machineId);
      if (row && (row.repo || row.kind === 'orchestration')) return deny(403, 'a workspace may not use an automation’s keys');
      if (!run || !held) return deny(401, 'that is not the key of a run that is going');
      if (this.host.now() >= run.expiresAt) return deny(401, 'the run’s time is over');
      // One run, one machine: the first to present its placeholder.
      if (run.machine && run.machine !== machineId) return deny(401, 'that key belongs to a run on another machine');
      run.machine = machineId;
      this.ran.set(machineId, run.grant.id);
      if (hostname !== VENDORS[held.vendor].host) return deny(401, 'that key is for another vendor');
      // Counted before anything is awaited, so requests sent together cannot pass the cap together.
      run.requests += 1;
      if (run.requests > run.grant.limits.maxRequestsPerRun) return deny(403, `over the ${run.grant.limits.maxRequestsPerRun} requests approved for one run`);

      run.live.set(abort, what);
      res.on('close', () => {
        if (!res.writableFinished) abort.abort();
      });
      const url = new URL(req.url ?? '/', 'https://router.invalid');
      // `..`, a backslash, a `#`: the path judged must be the path that was sent.
      if (req.url?.includes('#') || url.pathname !== `${ROUTES.inject}${input.path}`) return deny(404, 'the path is not in its plain form');
      if (req.headers['content-encoding']) return deny(415, 'a compressed request cannot be checked');
      const body = await readBody(req, MAX_REQUEST_BODY);
      const verdict: Verdict = VENDORS[held.vendor].judge({ method, path, query: url.searchParams, body }, { grant: run.grant, now: this.host.now() });
      if (!verdict.ok) return deny(403, verdict.reason);
      if ('answer' in verdict) return reply(res, 200, verdict.answer);
      if (verdict.query && run.pinned && !run.pinned.has(pinKey(verdict.query))) return deny(403, 'not one of the queries this version was tested with');

      const keyName = VENDORS[held.vendor].keyName;
      const key = await Promise.resolve()
        .then(() => this.deps.keys.keyValue(run.grant.id, keyName))
        .catch(() => null);
      if (!key) return deny(403, `no ${keyName} is stored for this automation`);
      if (!SENDABLE_KEY.test(key)) return deny(403, `the stored ${keyName} holds a space, a line break or another character that cannot be sent`);
      // The run, or the host, may have ended while the key was read.
      if (run.report || this.host.locked) return deny(401, 'the run ended');
      if (abort.signal.aborted) return this.gaveUp(run, what, res);
      if (verdict.query) run.queries.push(verdict.query);

      sent = true;
      const answer = await send(`${(this.deps.upstream ?? VENDOR_UPSTREAM)[held.vendor]}${verdict.send.path}${verdict.send.query}`, verdict.send, key, abort.signal);
      if (run.report || this.host.locked) return void res.destroy();
      const { status } = answer;
      if (status >= 300 && status < 400) return deny(502, 'the vendor answered with a redirect, which is not followed');
      if (answer.encoded) return deny(502, 'the vendor compressed its answer, which cannot be checked');
      if (answer.body.includes(key)) return deny(502, 'the vendor’s answer repeated the key');
      if (status >= 400) {
        // A refused key spoils any run. A test run passes only when every request did.
        const reason = status === 401 || status === 403 ? `the vendor refused the key (${status})` : `the vendor answered ${status}`;
        if (status === 401 || status === 403 || !run.pinned) note(status, reason);
        if (verdict.cut) return reply(res, status, reason);
        return passOn(res, answer);
      }
      if (!verdict.cut) return passOn(res, answer);
      const kept = verdict.cut(parseJson(answer.body));
      if (kept === null || kept === undefined) return deny(502, 'the vendor’s answer was not in the expected form');
      return reply(res, status, kept);
    } catch (err) {
      req.resume();
      // The client gave up, or the run was closed (which already said so).
      if (abort.signal.aborted) return this.gaveUp(run, what, res);
      if (err instanceof Refused) return deny(err.status, err.message);
      // Failed before anything was sent: the host could not judge it, so it counts as refused.
      if (!sent) return deny(502, `the request could not be checked: ${(err as Error).message}`.slice(0, 200));
      // Not a refusal: the script's own exit code says what a failure did. A test run needs every one to succeed.
      const reason = `the request failed: ${(err as Error).message}`.slice(0, 200);
      this.host.audit('automation-failed', { machine: machineId, automation: run?.grant.id ?? null, path: what, error: reason });
      if (run && !run.pinned) this.mark(run, what, reason);
      reply(res, 502, reason);
    } finally {
      run?.live.delete(abort);
    }
  }
}

export type Answer = { status: number; headers: IncomingHttpHeaders; body: Buffer; encoded: boolean };

/** The request as the rule wrote it, with the real key. Nothing the sandbox sent as a header goes with it. */
export function send(url: string, out: Upstream, key: string, signal: AbortSignal): Promise<Answer> {
  const target = new URL(url);
  const body = out.body === undefined ? undefined : Buffer.from(out.body);
  const headers = {
    authorization: `Bearer ${key}`,
    accept: 'application/json',
    'accept-encoding': 'identity',
    'user-agent': 'sideboard-automation',
    ...(body ? { 'content-type': 'application/json', 'content-length': body.length } : {}),
  };
  return new Promise((resolve, reject) => {
    const req = (target.protocol === 'http:' ? http : https).request(target, { method: out.method, headers, signal: AbortSignal.any([signal, AbortSignal.timeout(UPSTREAM_MS)]) }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        size += c.length;
        if (size > MAX_ANSWER) return void req.destroy(new Error('the vendor’s answer is too large'));
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode ?? 502, headers: res.headers, body: Buffer.concat(chunks), encoded: !/^(identity)?$/i.test(res.headers['content-encoding'] ?? '') }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}

export function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'));
  } catch {
    return null;
  }
}

const KEPT_HEADERS = ['content-type', 'retry-after', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset'];

export function passOn(res: ServerResponse, answer: Answer): void {
  if (res.headersSent) return void res.destroy();
  const headers = Object.fromEntries(KEPT_HEADERS.flatMap((h) => (answer.headers[h] === undefined ? [] : [[h, answer.headers[h]!]])));
  res.writeHead(answer.status, { ...headers, 'content-length': answer.body.length, 'cache-control': 'no-store' });
  res.end(answer.body);
}

/** A string is Sideboard's own reason, in the shape both vendors' clients read an error from. */
export function reply(res: ServerResponse, status: number, content: unknown): void {
  if (res.headersSent) return void res.destroy();
  const message = typeof content === 'string' ? `Sideboard: ${content}` : null;
  const body = Buffer.from(JSON.stringify(message === null ? content : { message, error: { code: 'sideboard_refused', message } }));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': body.length, 'cache-control': 'no-store' });
  res.end(body);
}

const deps = new WeakMap<CloudHost, AutomationDeps>();
const runs = new WeakMap<CloudHost, AutomationRuns>();

/** Give a host its key store, before its first run. */
export function provideAutomationKeys(host: CloudHost, provided: AutomationDeps): void {
  deps.set(host, provided);
}

/**
 * Open one firing's run. `queries` is what the version's test recorded, or
 * `'record'` for that test. `machineId` ties the run to its machine from the
 * start; without it, the first machine to use the placeholder is the one.
 * Throws, and the run must not start, when the host could not hold it to the
 * grant.
 */
export function openAutomationRun(host: CloudHost, input: { bundle: AutomationBundle; queries: AutomationQuery[] | 'record'; machineId?: string }): AutomationRun {
  if (!hostListsAutomations(host)) throw new Error('this cloud host does not run automations');
  if (host.locked) throw new Error('the cloud is locked');
  let found = runs.get(host);
  if (!found) {
    const provided = deps.get(host);
    if (!provided) throw new Error('this cloud host has no key store for automations');
    runs.set(host, (found = new AutomationRuns(host, provided)));
  }
  return found.start(input.bundle, input.queries, input.machineId ?? null);
}
