import { Socket } from 'node:net';
import { createSecureContext, TLSSocket, type SecureContext } from 'node:tls';
import { connectEdgeTunnel, type TunnelHandle } from '../../edge/tunnel-client.js';
import { createConnectorFront } from './front.js';
import { encodeIpcFrame, IpcFrameReader, parseHostMessage, type ChildToHost, type ConnectorResponse } from './ipc.js';

/**
 * The connector child (docs/system/self-hosted-cloud.md §17.1), uid `connector`.
 * A protocol adapter and nothing more:
 *
 * - it holds the outbound edge tunnel with the edge credential the host gives it;
 * - it ends TLS with the certificate and key the host gives it (the host runs
 *   ACME and keeps the account key);
 * - it parses HTTP and applies #566's limits on unauthenticated endpoints
 *   (`front.ts`), then forwards every request to the host over the IPC socket
 *   and writes back what the host answers.
 *
 * It holds no grant store, no token hashes, no scopes and no vault handle, and
 * decides nothing about authorization. Its whole environment is `PATH` and
 * `CONNECTOR_IPC_FD`; its only inherited descriptor is the IPC socket. With no
 * certificate it opens no tunnel, so the edge has nowhere to send a
 * ClientHello for its name and drops it.
 */

const HANDSHAKE_TIMEOUT_MS = 10_000;
/** A forwarded request the host has not answered by then gets 504 (wait_for_turn is at most 45 s). */
const RESPONSE_TIMEOUT_MS = 75_000;

export function runConnectorChild(fd = Number(process.env.CONNECTOR_IPC_FD)): void {
  if (!Number.isInteger(fd) || fd < 3) {
    process.stderr.write('connector child: CONNECTOR_IPC_FD is not set\n');
    process.exit(2);
  }
  const ipc = new Socket({ fd, readable: true, writable: true });
  // In production stderr is /dev/null; the last error also goes to the host in `stats`.
  let lastError: string | undefined;
  const log = (line: string) => {
    lastError = line.slice(0, 500);
    process.stderr.write(`[connector] ${line}\n`);
  };
  const send = (msg: ChildToHost) => {
    if (!ipc.destroyed) ipc.write(encodeIpcFrame(msg));
  };
  let context: SecureContext | null = null;
  let edge: { credential: string; tunnelUrl: string; host: string } | null = null;
  let tunnel: TunnelHandle | null = null;
  let tunnelState: 'connecting' | 'connected' | 'closed' = 'closed';
  let nextId = 1;
  const pending = new Map<number, (r: ConnectorResponse) => void>();

  const front = createConnectorFront(
    (req, signal) =>
      new Promise<ConnectorResponse>((resolve) => {
        const reqId = nextId++;
        const done = (r: ConnectorResponse) => {
          if (!pending.delete(reqId)) return;
          clearTimeout(timer);
          resolve(r);
        };
        const timer = setTimeout(() => done({ status: 504, headers: { 'content-type': 'application/json' }, body: '{"error":"timeout"}' }), RESPONSE_TIMEOUT_MS);
        pending.set(reqId, done);
        signal.addEventListener('abort', () => {
          if (pending.has(reqId)) send({ type: 'stream-cancel', reqId });
          done({ status: 499, headers: {}, body: '' });
        });
        send({ type: 'request', reqId, ...req });
      }),
    { log },
  );

  const startTunnel = () => {
    // Both a certificate and an edge session, or no tunnel at all.
    if (!context || !edge || tunnel) return;
    const current = edge;
    tunnelState = 'connecting';
    tunnel = connectEdgeTunnel({
      url: current.tunnelUrl,
      credential: () => edge?.credential ?? current.credential,
      log,
      onState: (state) => {
        tunnelState = state === 'connected' ? 'connected' : 'connecting';
      },
      onStream: (raw, clientAddress) => {
        if (!context) return raw.destroy();
        const tls = new TLSSocket(raw, { isServer: true, secureContext: context, ALPNProtocols: ['http/1.1'] });
        const deadline = setTimeout(() => tls.destroy(), HANDSHAKE_TIMEOUT_MS);
        tls.once('secure', () => clearTimeout(deadline));
        tls.once('close', () => clearTimeout(deadline));
        tls.on('error', () => raw.destroy());
        front.accept(tls, clientAddress);
      },
    });
  };

  const stopTunnel = () => {
    tunnel?.close();
    tunnel = null;
    tunnelState = 'closed';
  };

  const shutdown = () => {
    stopTunnel();
    front.close();
    for (const done of [...pending.values()]) done({ status: 503, headers: { 'content-type': 'text/plain' }, body: 'Your cloud host is not serving.' });
    ipc.end();
    setTimeout(() => process.exit(0), 50).unref();
  };

  const reader = new IpcFrameReader(
    (raw) => {
      const msg = parseHostMessage(raw);
      if (!msg) return;
      switch (msg.type) {
        case 'cert':
          try {
            context = createSecureContext({ key: msg.key, cert: msg.chain });
          } catch (err) {
            log(`certificate refused: ${err instanceof Error ? err.message : String(err)}`);
            return;
          }
          startTunnel();
          return;
        case 'edge': {
          const moved = edge && (edge.host !== msg.host || edge.tunnelUrl !== msg.tunnelUrl);
          edge = { credential: msg.credential, tunnelUrl: msg.tunnelUrl, host: msg.host };
          if (moved) stopTunnel();
          if (tunnel) tunnel.renewCredential(msg.credential);
          else startTunnel();
          return;
        }
        case 'state':
          // Informational: the host answers 503 itself in hold (R4). Stopped closes the tunnel.
          if (msg.state === 'stopped') stopTunnel();
          return;
        case 'response':
          pending.get(msg.reqId)?.({ status: msg.status, headers: msg.headers, body: msg.body });
          return;
        case 'close':
          pending.get(msg.reqId)?.({ status: 503, headers: {}, body: '' });
          return;
        case 'shutdown':
          shutdown();
          return;
      }
    },
    () => {
      log('IPC frame over the limit; stopping');
      shutdown();
    },
  );
  ipc.on('data', (chunk: Buffer) => reader.push(chunk));
  // The host went away: nothing to forward to, so nothing is served.
  ipc.on('close', () => {
    stopTunnel();
    process.exit(0);
  });
  ipc.on('error', () => undefined);
  const stats = setInterval(() => send({ type: 'stats', ...front.stats(), tunnel: tunnelState, ...(lastError ? { error: lastError } : {}) }), 30_000);
  stats.unref();
}
