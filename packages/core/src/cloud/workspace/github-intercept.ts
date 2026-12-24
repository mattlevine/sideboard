import http, { type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import type net from 'node:net';
import { Duplex } from 'node:stream';
import type { TLSSocket } from 'node:tls';
import type { GithubTls } from './github-ca.js';
import { pinnedSocket, type HostTarget } from './host-link.js';
import { GITHUB_HOSTS, MACHINE_HEADER, ROUTES } from './wire.js';

/**
 * github.com and api.github.com, ended in the egress proxy and carried to the
 * cloud host (docs/system/self-hosted-cloud.md §2.5, S4): the request goes
 * over the pinned 8791 connection as `/inject/<host><path>` with this
 * machine's token, and the host decides what reaches GitHub. Nothing for
 * these two names is ever spliced through.
 */

const HOP = /^(connection|keep-alive|proxy-.*|transfer-encoding|upgrade|te|trailer|expect|host|x-sideboard-machine)$/i;
const carried = (headers: IncomingHttpHeaders) => Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP.test(k)));

export type Intercept = {
  /** Take over a client whose ClientHello (in `first`) named one of the two hosts. */
  take(client: net.Socket, first: Buffer): void;
};

export function githubIntercept(opts: { tls: GithubTls; router: HostTarget; machineToken: string; onError?: (reason: string) => void }): Intercept {
  const fail = (res: ServerResponse, status: number, reason: string) => {
    opts.onError?.(reason);
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, { 'content-type': 'text/plain', connection: 'close' });
    res.end(`Sideboard: ${reason}\n`);
  };

  const forward = async (req: IncomingMessage, res: ServerResponse) => {
    const sni = (req.socket as TLSSocket & { servername?: string }).servername?.toLowerCase() ?? '';
    const host = (req.headers.host ?? '').toLowerCase().replace(/:443$/, '');
    // One connection, one name: a request for another host on it is not carried (§2.5).
    if (host !== sni || !(GITHUB_HOSTS as readonly string[]).includes(host)) return fail(res, 421, 'the request is for another host than the connection');
    if (!req.url?.startsWith('/')) return fail(res, 400, 'not a path');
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
  };

  // Not listening anywhere: connections are handed to it.
  const server = https.createServer({ cert: opts.tls.cert, key: opts.tls.key, ALPNProtocols: ['http/1.1'], requestTimeout: 15 * 60_000 }, (req, res) => void forward(req, res));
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
