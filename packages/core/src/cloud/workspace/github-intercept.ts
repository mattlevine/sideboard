import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import { Duplex } from 'node:stream';
import { createSecureContext, type SecureContext, type TLSSocket } from 'node:tls';
import type { ProxyTls } from './github-ca.js';
import { pinnedSocket, type HostTarget } from './host-link.js';
import { hostName, isGithubHost, MACHINE_HEADER, ROUTES } from './wire.js';

/**
 * GitHub's hosts, ended in the egress proxy and carried to the cloud host
 * (docs/system/self-hosted-cloud.md §2.5, S4): the request goes over the
 * pinned 8791 connection as `/inject/<host><path>` with this machine's token,
 * and the host decides what reaches GitHub. Nothing for these names is ever
 * spliced through. An automation machine's vendor hosts are carried the same
 * way (automation-intercept.ts).
 */

const HOP = /^(connection|keep-alive|proxy-.*|transfer-encoding|upgrade|te|trailer|expect|host|x-sideboard-machine)$/i;
const carried = (headers: IncomingHttpHeaders) => Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP.test(k)));

export type Intercept = {
  /** Take over a client whose ClientHello (in `first`) named one of GitHub's hosts. */
  take(client: net.Socket, first: Buffer): void;
};

export type InterceptOptions = { tls: ProxyTls; router: HostTarget; machineToken: string; onError?: (reason: string) => void };

export function githubIntercept(opts: InterceptOptions): Intercept {
  return carryIntercept(opts, { matches: isGithubHost, fallback: 'github.com', refused: 'not a GitHub host' });
}

type Names = { matches(host: string): boolean; fallback: string; refused: string };

export type Answer = (res: ServerResponse, status: number, reason: string) => void;

/** End TLS for the names `matches` takes, and carry each request to the host's `/inject/` route. */
export function carryIntercept(opts: InterceptOptions, names: Names): Intercept {
  return terminate(opts, names, async (req, res, host, fail) => {
    let socket: TLSSocket;
    try {
      socket = await pinnedSocket(opts.router);
    } catch (err) {
      return fail(res, 502, `cloud host: ${(err as Error).message}`);
    }
    const upstream = http.request({
      method: req.method,
      path: `${ROUTES.inject}${host}${req.url}`,
      headers: { ...carried(req.headers), host: 'router.sideboard.internal', [MACHINE_HEADER]: opts.machineToken, connection: 'close' },
      createConnection: () => socket,
    });
    upstream.on('response', (up) => {
      res.writeHead(up.statusCode ?? 502, carried(up.headers) as http.OutgoingHttpHeaders);
      up.pipe(res);
      up.on('error', () => res.destroy());
    });
    upstream.on('error', (err) => fail(res, 502, `cloud host: ${err.message}`));
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  });
}

/**
 * End TLS for the names `matches` takes, one name to a connection, and give
 * each request to `handle`. `fail` answers it with Sideboard's reason.
 */
export function terminate(
  opts: Pick<InterceptOptions, 'tls' | 'onError'>,
  names: Names,
  handle: (req: IncomingMessage, res: ServerResponse, host: string, fail: Answer) => Promise<void>,
): Intercept {
  const fail: Answer = (res, status, reason) => {
    opts.onError?.(reason);
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, { 'content-type': 'text/plain', connection: 'close' });
    res.end(`Sideboard: ${reason}\n`);
  };

  const forward = async (req: IncomingMessage, res: ServerResponse) => {
    const sni = hostName((req.socket as TLSSocket & { servername?: string }).servername ?? '');
    const host = hostName((req.headers.host ?? '').replace(/:443$/, ''));
    // One connection, one name: a request for another host on it is not carried (§2.5).
    if (host !== sni || !names.matches(host)) return fail(res, 421, 'the request is for another host than the connection');
    if (!req.url?.startsWith('/')) return fail(res, 400, 'not a path');
    await handle(req, res, host, fail);
  };

  const contexts = new Map<string, SecureContext>();
  const contextFor = (servername: string): SecureContext => {
    const host = hostName(servername);
    let context = contexts.get(host);
    if (!context) {
      if (contexts.size >= 200) contexts.clear();
      context = createSecureContext({ cert: opts.tls.issue(host), key: opts.tls.key });
      contexts.set(host, context);
    }
    return context;
  };

  // Not listening anywhere: connections are handed to it.
  const server = https.createServer(
    {
      // For a client that names no host; one that does gets its own name's certificate.
      cert: opts.tls.issue(names.fallback),
      key: opts.tls.key,
      SNICallback: (servername, done) => {
        if (!names.matches(servername)) return done(new Error(names.refused));
        done(null, contextFor(servername));
      },
      ALPNProtocols: ['http/1.1'],
      requestTimeout: 15 * 60_000,
    },
    (req, res) => void forward(req, res),
  );
  server.on('tlsClientError', (err) => opts.onError?.(`a client would not use the proxy’s certificate (${err.message})`));

  return {
    take(client, first) {
      const wrapped = new Duplex({
        read: () => void client.resume(),
        write: (chunk, _enc, done) => void client.write(chunk, done),
        final: (done) => void client.end(done),
        destroy: (err, done) => {
          client.destroy();
          done(err);
        },
      });
      wrapped.push(first);
      client.on('data', (d: Buffer) => {
        if (!wrapped.push(d)) client.pause();
      });
      client.on('end', () => wrapped.push(null));
      client.on('error', () => wrapped.destroy());
      client.on('close', () => wrapped.destroy());
      server.emit('connection', wrapped);
      client.resume();
    },
  };
}
