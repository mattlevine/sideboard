import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import { Transform } from 'node:stream';
import { optionalServiceSpec, type OptionalServiceId } from '../../integrations/optional-services.js';
import { TokenBuckets } from '../../mcp/http/rate-limit.js';
import { readBody, Refused } from '../github/http.js';
import { CONNECTIONS_FEATURE, connectionEnvName } from '../connection-item.js';
import { connectionServiceOf, hasNoCheckout, hostName, type LaunchEnvRequest } from '../workspace/wire.js';
import { heldConnections, holdsConnectionToken } from './connection-release.js';
import { judgeConnection, type ConnectionVerdict, type VendorRead } from './connection-rules.js';
import type { CloudHost } from './cloud-host.js';
import { hostListsOf } from './host-options.js';
import { carriesConnectionPlaceholder, looksLikeConnectionPlaceholder } from './launch-bearers.js';
import type { MachineRecord, RouterHost } from './router.js';

/**
 * A connected Vercel or Supabase token stays on the cloud host
 * (docs/system/self-hosted-cloud.md §28.4). A launch gets a placeholder under
 * the CLI's variable; the machine's egress proxy carries each request for a
 * name of the two vendors' APIs here as `/inject/<host><path>`, shared or not;
 * the host refuses what connection-rules.ts refuses, puts the token in place
 * of the placeholder and streams both ways. A request with any other
 * credential goes on as it was, under the same rules against deleting a
 * project. Nothing is followed: a redirect goes back to the client.
 */

export type ConnectionUpstream = Record<OptionalServiceId, string>;

export type ConnectionOptions = { /** Tests: fake vendors. Unset: the name the request was for. */ upstream?: ConnectionUpstream };

/** Why a machine that cannot send the vendors' names here gets no launch: a rule would not hold on it. */
export const OLD_IMAGE = 'this workspace is older than your cloud host; make a new cloud workspace';

/** A body a rule reads: a project's settings, not an upload. */
const MAX_CHECKED_BODY = 512 * 1024;
const MAX_LOOKUP = 4 * 1024 * 1024;
/** Silence this long ends a request; a followed log sends more often. */
const IDLE_MS = 5 * 60_000;
/** Calls one machine may make: a burst, then this many a minute. Each one is logged. */
const CALL_BURST = 5000;
const CALLS_PER_MINUTE = 6000;

/** Not carried: the connection's own headers, the machine's, and any that could re-route or re-method a request. */
const DROPPED = /^(connection|keep-alive|proxy-.*|transfer-encoding|upgrade|te|trailer|expect|host|cookie|forwarded|x-forwarded-.*|x-real-ip|x-http-method|x-http-method-override|x-method-override|x-original-url|x-rewrite-url|x-middleware-.*|x-matched-path|x-invoke-path|x-sideboard-machine)$/i;
const DROPPED_BACK = /^(connection|keep-alive|proxy-.*|transfer-encoding|upgrade|trailer|set-cookie)$/i;

type Held = { service: OptionalServiceId; launchId: string; token: string; abort: AbortController };

type Upstream = { url: URL; transport: typeof http | typeof https };

/** Which workspaces may use the connections: a checkout's, and not an automation's (S5). */
function eligible(host: CloudHost, machine: MachineRecord): boolean {
  const row = host.machines.byMachine(machine.machineId);
  return Boolean(row && !machine.automation && row.workspaceId === machine.workspaceId && !hasNoCheckout(row.kind) && !row.promptAutomation && row.state !== 'archived' && row.state !== 'quarantined');
}

/** Destroys the stream rather than let the token through, holding back only what could be the start of it. */
function withoutToken(token: Buffer): Transform {
  let kept = Buffer.alloc(0);
  return new Transform({
    transform(chunk: Buffer, _enc, done) {
      const data = kept.length ? Buffer.concat([kept, chunk]) : chunk;
      if (data.includes(token)) return done(new Error('the vendor’s answer repeated the token'));
      let tail = Math.min(token.length - 1, data.length);
      while (tail > 0 && !data.subarray(data.length - tail).equals(token.subarray(0, tail))) tail--;
      kept = Buffer.from(data.subarray(data.length - tail));
      done(null, data.subarray(0, data.length - tail));
    },
    flush(done) {
      done(null, kept);
    },
  });
}

function reply(res: ServerResponse, status: number, reason: string): void {
  if (res.headersSent) return void res.destroy();
  const message = `Sideboard: ${reason}`;
  // The shape both vendors' clients read an error from.
  const body = Buffer.from(JSON.stringify({ message, error: { code: 'sideboard_refused', message } }));
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': body.length, 'cache-control': 'no-store' });
  res.end(body);
}

const carried = (headers: IncomingHttpHeaders, drop: RegExp): http.OutgoingHttpHeaders => Object.fromEntries(Object.entries(headers).filter(([k, v]) => v !== undefined && !drop.test(k)));

class Connections {
  private readonly live = new Set<Held>();
  private readonly budget = new TokenBuckets(CALLS_PER_MINUTE, CALL_BURST);

  constructor(private readonly host: CloudHost) {
    // Lock, a revoke, a launch's end: what a launch still has open is cut.
    host.router.bearers.onEnd((ended) => {
      const gone = new Set(ended.map((b) => b.launchId));
      for (const l of this.live) if (gone.has(l.launchId)) l.abort.abort();
    });
    host.store.onVaultChanged(() => {
      if (this.live.size === 0) return;
      const held = this.held();
      for (const l of this.live) if (l.token && held.get(l.service) !== l.token) l.abort.abort();
    });
  }

  held(): Map<OptionalServiceId, string> {
    if (this.host.locked) return new Map();
    return heldConnections(this.host.store.vault().items, new Set(this.host.state.revoked));
  }

  /** The launch's env gets a placeholder for each held connection, and no env file that holds a connected token. */
  addTo(release: RouterHost['releaseLaunchEnv']): RouterHost['releaseLaunchEnv'] {
    return async (machine, req: LaunchEnvRequest, launchId) => {
      // `connections`: an image that can carry the vendors' names here.
      if (!machine.automation && req.connections !== true) {
        this.host.audit('launch-withheld', { machine: machine.machineId, workspace: machine.workspaceId, reason: OLD_IMAGE });
        return { refused: OLD_IMAGE };
      }
      const out = await release(machine, req, launchId);
      if ('refused' in out) return out;
      const held = this.held();
      this.withholdFiles(machine, out, held);
      // A clone's launch runs nothing of the repo's.
      if (req.clone || !eligible(this.host, machine)) return out;
      const names: string[] = [];
      for (const service of held.keys()) {
        const value = this.host.router.bearers.issueConnection(launchId, service);
        if (!value) continue;
        const name = connectionEnvName(service);
        out.env[name] = value;
        if (!out.released.includes(name)) out.released.push(name);
        names.push(name);
      }
      if (names.length === 0) return out;
      this.host.audit('connection-placeholders', { machine: machine.machineId, workspace: machine.workspaceId, launch: launchId, names });
      return { ...out, connections: names };
    };
  }

  /**
   * All of them or none: a list with a file left out would remove that file.
   * The Mac sends them again without the token once it sees this host takes connections.
   */
  private withholdFiles(machine: MachineRecord, out: { envFiles?: { files: { data: string }[] } }, held: Map<OptionalServiceId, string>): void {
    const retired = this.host.store.vault().retiredConnections ?? [];
    if (held.size === 0 && retired.length === 0) return;
    if (!out.envFiles?.files.some((f) => holdsConnectionToken(Buffer.from(f.data, 'base64').toString('utf8'), held, retired))) return;
    delete out.envFiles;
    this.host.audit('launch-withheld', { machine: machine.machineId, workspace: machine.workspaceId, reason: 'an env file holds a connected token' });
  }

  async handle(req: IncomingMessage, res: ServerResponse, input: { machine: MachineRecord; path: string }): Promise<void> {
    const { machine } = input;
    const { machineId, workspaceId } = machine;
    const slash = input.path.indexOf('/');
    const hostname = hostName(slash < 0 ? input.path : input.path.slice(0, slash));
    const path = slash < 0 ? '/' : input.path.slice(slash);
    const raw = req.url ?? '/';
    const search = raw.includes('?') ? raw.slice(raw.indexOf('?')) : '';
    const method = req.method ?? 'GET';
    const what = `${method} ${hostname}${path}`.slice(0, 200);
    const deny = (status: number, reason: string) => {
      req.resume();
      this.host.router.refusals.record(machineId, 'connection-refused', { machine: machineId, workspace: workspaceId, status, path: what, reason: reason.slice(0, 300) }, { target: what });
      reply(res, status, reason);
    };
    const service = connectionServiceOf(hostname);
    if (!service) return deny(404, 'not a vendor this host carries');
    const held: Held = { service, launchId: '', token: '', abort: new AbortController() };
    try {
      if (this.host.locked) return deny(403, 'the cloud is locked');
      const admitted = this.host.admission('workspace-launch');
      if (!admitted.allow) return deny(503, admitted.reason);
      const wait = this.budget.take(machineId, this.host.now());
      if (wait > 0) {
        res.setHeader('retry-after', String(wait));
        return deny(429, 'too many calls; try again shortly');
      }

      const authorization = req.headers.authorization?.trim() ?? '';
      const credential = /^(?:Bearer|token)\s+(\S+)$/i.exec(authorization)?.[1] ?? '';
      const shared = looksLikeConnectionPlaceholder(credential);
      /** The token for this request, read at the moment it is used. */
      const token = (): string | null => {
        const found = this.host.router.bearers.resolveConnection(credential, machineId);
        if (!found || found.service !== service || !eligible(this.host, machine)) return null;
        held.launchId = found.binding.launchId;
        held.token = this.held().get(service) ?? '';
        return held.token || null;
      };
      const gone = `that ${optionalServiceSpec(service).label} connection is not shared with this launch`;
      // A placeholder anywhere else is worthless to the vendor, and is not sent to it.
      if (!shared && carriesConnectionPlaceholder(authorization)) return deny(401, gone);
      if (shared && !token()) return deny(401, gone);
      // vercel.com is the website too: the person's token goes only to what is the API there.
      if (shared && hostname === 'vercel.com' && !path.startsWith('/api/')) return deny(403, 'a connected token is used only at the vendor’s API');
      if (raw.includes('#')) return deny(403, 'the path is not in its plain form');

      const verdict: ConnectionVerdict = judgeConnection({ service, method, path, query: new URLSearchParams(search), shared });
      if (verdict.kind === 'refuse') return deny(403, verdict.reason);

      this.live.add(held);
      res.on('close', () => {
        this.live.delete(held);
        if (!res.writableFinished) held.abort.abort();
      });
      held.abort.signal.addEventListener('abort', () => res.destroy(), { once: true });
      const credentials = (): string | null => (shared ? (token() ? `Bearer ${held.token}` : null) : authorization);

      if (verdict.first) {
        const auth = credentials();
        if (auth === null) return deny(401, gone);
        const why = await verdict.first(this.reader(this.upstream(service, hostname), auth, shared ? held.token : '', held.abort.signal));
        if (why) return deny(403, why);
      }
      let body: Buffer | null = null;
      if (verdict.body) {
        if (req.headers['content-encoding']) return deny(415, 'a compressed request cannot be checked');
        body = await readBody(req, MAX_CHECKED_BODY);
        let json: unknown;
        try {
          json = body.length ? JSON.parse(body.toString('utf8')) : undefined;
        } catch {
          return deny(415, 'the request could not be read, so it was not sent');
        }
        const why = verdict.body(json);
        if (why) return deny(403, why);
      }
      // The launch or the connection may have ended during the awaits above.
      const auth = credentials();
      if (auth === null || held.abort.signal.aborted || this.host.locked) return deny(401, gone);

      const headers = carried(req.headers, DROPPED);
      if (auth) headers.authorization = auth;
      if (shared) {
        // The answer is read for the token on its way back, so it must come as it is.
        headers['accept-encoding'] = 'identity';
        delete headers.range;
        delete headers['if-range'];
      }
      // An answer to be rewritten has to come whole, not as "unchanged".
      if (verdict.answer) for (const h of ['if-none-match', 'if-modified-since']) delete headers[h];
      if (body) headers['content-length'] = body.length;
      else if (req.headers['content-length'] === undefined && req.headers['transfer-encoding']) headers['transfer-encoding'] = 'chunked';
      this.send({ req, res, machine, service, upstream: this.upstream(service, hostname), method, url: `${path}${search}`, headers, body, held, shared, rewrite: verdict.answer, deny, what });
    } catch (err) {
      req.resume();
      if (held.abort.signal.aborted) return void res.destroy();
      if (err instanceof Refused) return deny(err.status, err.message);
      // Failed before anything went to the vendor: the host could not judge it.
      deny(502, `the request could not be checked: ${(err as Error).message}`.slice(0, 200));
    }
  }

  private upstream(service: OptionalServiceId, hostname: string): Upstream {
    const url = new URL(this.host.opts.connections?.upstream?.[service] ?? `https://${hostname}`);
    return { url, transport: url.protocol === 'http:' ? http : https };
  }

  /** A GET for a rule, with the request's own credential; the answer stays on the host. */
  private reader({ url, transport }: Upstream, authorization: string, token: string, signal: AbortSignal): VendorRead {
    return (path) =>
      new Promise((resolve, reject) => {
        const headers = { authorization, accept: 'application/json', 'accept-encoding': 'identity', 'user-agent': 'sideboard-cloud' };
        const out = transport.request({ protocol: url.protocol, hostname: url.hostname, port: url.port, path, headers, signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) }, (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on('data', (c: Buffer) => {
            size += c.length;
            if (size > MAX_LOOKUP) return void out.destroy(new Error('the vendor’s answer is too large'));
            chunks.push(c);
          });
          res.on('error', reject);
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let body: unknown = null;
            try {
              body = token && text.includes(token) ? null : JSON.parse(text);
            } catch {
              // Not JSON: the rule finds nothing in it.
            }
            resolve({ status: res.statusCode ?? 502, body });
          });
        });
        out.on('error', reject);
        out.end();
      });
  }

  /** Reads a whole answer, checks it for the token, and hands on what `rewrite` leaves of it. */
  private rewrite(answer: IncomingMessage, token: string, rewrite: (json: unknown) => unknown, done: (body: Buffer) => void, fail: (reason: string) => void): void {
    const chunks: Buffer[] = [];
    let size = 0;
    answer.on('data', (c: Buffer) => {
      size += c.length;
      if (size <= MAX_LOOKUP) return void chunks.push(c);
      answer.removeAllListeners('data').removeAllListeners('end');
      fail('the vendor’s answer is too large to check');
    });
    answer.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.includes(token)) return fail('the vendor’s answer repeated the token');
      let body: Buffer;
      try {
        body = Buffer.from(JSON.stringify(rewrite(JSON.parse(text))));
      } catch {
        return fail('the vendor’s answer could not be checked');
      }
      done(body);
    });
  }

  private send(call: {
    req: IncomingMessage;
    res: ServerResponse;
    machine: MachineRecord;
    service: OptionalServiceId;
    upstream: Upstream;
    method: string;
    url: string;
    headers: http.OutgoingHttpHeaders;
    body: Buffer | null;
    held: Held;
    shared: boolean;
    rewrite?: (json: unknown) => unknown;
    deny: (status: number, reason: string) => void;
    what: string;
  }): void {
    const { req, res, service, method, held, shared, deny } = call;
    const { url, transport } = call.upstream;
    let answered = false;
    const fail = (status: number, reason: string) => {
      if (held.abort.signal.aborted) return void res.destroy();
      deny(status, reason);
    };
    // Every call that goes to the vendor: who, where and how it ended. Never a query or a body.
    const log = (status: number) =>
      this.host.audit('connection-call', { machine: call.machine.machineId, workspace: call.machine.workspaceId, vendor: service, call: call.what, launch: held.launchId || null, shared, status });
    const out = transport.request({ protocol: url.protocol, hostname: url.hostname, port: url.port, method, path: call.url, headers: { ...call.headers, host: url.host }, signal: held.abort.signal });
    out.setTimeout(IDLE_MS, () => out.destroy(new Error('the vendor did not answer in time')));
    out.on('error', (err) => {
      if (!answered) log(0);
      fail(502, `the request failed: ${err.message}`.slice(0, 200));
    });
    out.on('response', (answer) => {
      answered = true;
      const status = answer.statusCode ?? 502;
      log(status);
      const headers = carried(answer.headers, DROPPED_BACK);
      const token = shared ? held.token : '';
      if (token) {
        if (!/^(identity)?$/i.test(answer.headers['content-encoding'] ?? '')) return void (out.destroy(), fail(502, 'the vendor compressed its answer, which cannot be checked'));
        if (Object.values(headers).flat().some((v) => String(v).includes(token))) return void (out.destroy(), fail(502, 'the vendor’s answer repeated the token'));
        // What is read for the token may be cut: the client is not told a length that might not come.
        if (method !== 'HEAD') delete headers['content-length'];
      }
      answer.on('error', () => res.destroy());
      if (call.rewrite && token && method !== 'HEAD' && status >= 200 && status < 300) {
        return this.rewrite(answer, token, call.rewrite, (body) => void (delete headers.etag, res.writeHead(status, { ...headers, 'content-length': body.length }).end(body)), (reason) => (out.destroy(), fail(502, reason)));
      }
      if (!token || method === 'HEAD') {
        res.writeHead(status, headers);
        answer.pipe(res);
        return;
      }
      const clean = withoutToken(Buffer.from(token));
      // Nothing is sent until the first of it has passed, so a short answer that repeats the token is refused whole.
      clean.once('data', (first: Buffer) => {
        res.writeHead(status, headers);
        res.write(first);
        clean.pipe(res);
      });
      clean.once('end', () => {
        if (!res.headersSent) res.writeHead(status, headers).end();
      });
      clean.on('error', (err) => {
        out.destroy();
        fail(502, err.message);
      });
      answer.pipe(clean);
    });
    res.on('close', () => {
      if (!res.writableFinished) out.destroy();
    });
    if (call.body) out.end(call.body);
    else {
      req.on('error', () => out.destroy());
      req.pipe(out);
    }
  }
}

/** For the `welcome` of a workspace: whether its proxy is to carry the vendors' names here. */
export function connectionsWelcome(host: CloudHost): { connections?: true } {
  return hostListsOf(host.opts).includes(CONNECTIONS_FEATURE) ? { connections: true } : {};
}

/**
 * Mount the route on a host that lists `connections`, and give its launches
 * their placeholders. Any other host releases as before.
 */
export function serveConnections(host: CloudHost, release: RouterHost['releaseLaunchEnv']): RouterHost['releaseLaunchEnv'] {
  if (!hostListsOf(host.opts).includes(CONNECTIONS_FEATURE)) return release;
  const connections = new Connections(host);
  host.router.mount('connections', (req, res, ctx) => void connections.handle(req, res, ctx));
  return connections.addTo(release);
}
