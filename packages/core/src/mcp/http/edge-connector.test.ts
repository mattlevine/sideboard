import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { connect, type TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { signEdgeCredential } from '../../edge/protocol.js';
import { startEdgeServer, type EdgeHandle } from '../../edge/server.js';
import { clientHello, hasOpenssl, selfSignedCert, until } from '../../edge/test-support.js';
import { connect as tcpConnect } from 'node:net';
import type { EdgeSessionView } from './connector-ipc.js';
import { edgeCertDir, startEdgeConnector, type EdgeConnectorHandle, type IssueEdgeCertificate } from './edge-connector.js';

const ZONE = 'mac.localhost';
const HOST = `m-abcdefghjkmn.${ZONE}`;
const STAGING = 'https://acme-staging.example.test/directory';
const PRODUCTION = 'https://acme.example.test/directory';
const keys = generateKeyPairSync('ed25519');
const relayPrivate = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const relayPublic = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

/** Stands in for ACME: a self-signed certificate whose O names the CA it came from. */
function fakeIssuer(calls: string[]): IssueEdgeCertificate {
  return async (session) => {
    const { host, acmeDirectory } = session();
    calls.push(acmeDirectory);
    return selfSignedCert(host, { org: new URL(acmeDirectory).hostname, days: 30 });
  };
}

function session(edge: EdgeHandle, acmeDirectory: string): EdgeSessionView {
  const expiresAt = Date.now() + 60_000;
  return {
    host: HOST,
    mcpUrl: `https://${HOST}:${edge.tlsPort}/mcp`,
    tunnelUrl: `ws://[::1]:${edge.tunnelPort}/tunnel`,
    acmeDirectory,
    credential: signEdgeCredential(relayPrivate, { host: HOST, deviceId: 'd1', exp: expiresAt }),
    dnsCredential: signEdgeCredential(relayPrivate, { host: HOST, deviceId: 'd1', exp: expiresAt }, 'dns'),
    expiresAt,
    relayOrigin: 'http://127.0.0.1:1',
  };
}

/** The certificate the Mac serves through the edge: which CA's (its O). */
function servedBy(edge: EdgeHandle): Promise<string> {
  return new Promise((resolve, reject) => {
    const s: TLSSocket = connect({ host: '::1', port: edge.tlsPort, servername: HOST, rejectUnauthorized: false }, () => {
      resolve(String(s.getPeerCertificate().subject?.O ?? ''));
      s.destroy();
    });
    s.on('error', reject);
  });
}

/** The Mac side of a stream: finish the handshake, serve nothing. */
const serveNothing = (tls: Duplex) => tls.on('error', () => {}).resume();

let edge: EdgeHandle | null = null;
let connector: EdgeConnectorHandle | null = null;
afterEach(async () => {
  connector?.stop();
  await edge?.close();
  edge = connector = null;
});

describe.skipIf(!hasOpenssl)('edge connector certificates', () => {
  it('serves a production certificate once the relay switches from staging, without reusing the cached staging one', async () => {
    edge = await startEdgeServer({ zone: ZONE, relayPublicKey: relayPublic, host: '::1' });
    const e = edge;
    const root = mkdtempSync(join(tmpdir(), 'sb-edge-certs-'));
    const calls: string[] = [];
    const start = (acme: string) =>
      startEdgeConnector({
        session: session(e, acme),
        dir: root,
        issue: fakeIssuer(calls),
        accept: serveNothing,
        onState: () => {},
      });

    // A dry run against staging leaves a staging certificate on disk.
    connector = start(STAGING);
    await until(() => e.tunnelHosts().includes(HOST));
    expect(await servedBy(e)).toBe('acme-staging.example.test');
    connector.stop();
    await until(() => e.tunnelHosts().length === 0);

    // Next start, the relay points at production: the cached staging certificate is not this CA's.
    connector = start(PRODUCTION);
    await until(() => e.tunnelHosts().includes(HOST));
    expect(calls).toEqual([STAGING, PRODUCTION]);
    expect(await servedBy(e)).toBe('acme.example.test');
    expect(existsSync(join(edgeCertDir(root, { host: HOST, acmeDirectory: STAGING }), 'cert.pem'))).toBe(true);
    expect(existsSync(join(edgeCertDir(root, { host: HOST, acmeDirectory: PRODUCTION }), 'cert.pem'))).toBe(true);

    // A restart on the same CA reuses its certificate.
    connector.stop();
    await until(() => e.tunnelHosts().length === 0);
    connector = start(PRODUCTION);
    await until(async () => e.tunnelHosts().includes(HOST) && (await servedBy(e)) === 'acme.example.test');
    expect(calls).toEqual([STAGING, PRODUCTION]);
  }, 30_000);

  it('switches CA while running when a new session names another directory, and only renews the credential otherwise', async () => {
    edge = await startEdgeServer({ zone: ZONE, relayPublicKey: relayPublic, host: '::1' });
    const e = edge;
    const calls: string[] = [];
    connector = startEdgeConnector({
      session: session(e, STAGING),
      dir: mkdtempSync(join(tmpdir(), 'sb-edge-certs-')),
      issue: fakeIssuer(calls),
      accept: serveNothing,
      onState: () => {},
    });
    await until(() => e.tunnelHosts().includes(HOST));
    connector.update(session(e, STAGING));
    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toEqual([STAGING]);
    connector.update(session(e, PRODUCTION));
    // The old tunnel closes and a new one opens; a probe in between may be refused.
    await until(async () => e.tunnelHosts().includes(HOST) && (await servedBy(e).catch(() => '')) === 'acme.example.test');
    expect(calls).toEqual([STAGING, PRODUCTION]);
  }, 30_000);

  it('closes a connection whose TLS handshake stalls, freeing its stream', async () => {
    edge = await startEdgeServer({ zone: ZONE, relayPublicKey: relayPublic, host: '::1' });
    const e = edge;
    connector = startEdgeConnector({
      session: session(e, PRODUCTION),
      dir: mkdtempSync(join(tmpdir(), 'sb-edge-certs-')),
      issue: fakeIssuer([]),
      accept: serveNothing,
      onState: () => {},
      handshakeTimeoutMs: 300,
    });
    await until(() => e.tunnelHosts().includes(HOST));
    // A ClientHello and then nothing: the client never finishes the handshake.
    const c = tcpConnect({ host: '::1', port: e.tlsPort });
    c.on('error', () => {});
    c.on('data', () => {});
    const started = Date.now();
    const closed = new Promise<number>((resolve) => c.once('close', () => resolve(Date.now() - started)));
    c.write(await clientHello(HOST));
    const ms = await closed;
    expect(ms).toBeGreaterThanOrEqual(250);
    expect(ms).toBeLessThan(3000);
  }, 20_000);

  it('retries a failed first issuance with backoff, then serves', async () => {
    edge = await startEdgeServer({ zone: ZONE, relayPublicKey: relayPublic, host: '::1' });
    const e = edge;
    const calls: string[] = [];
    const states: string[] = [];
    const real = fakeIssuer(calls);
    connector = startEdgeConnector({
      session: session(e, PRODUCTION),
      dir: mkdtempSync(join(tmpdir(), 'sb-edge-certs-')),
      issue: async (s, key, log) => {
        if (calls.length === 0) {
          calls.push('failed');
          throw new Error('DNS update failed');
        }
        return real(s, key, log);
      },
      issueRetryMs: [100],
      accept: serveNothing,
      onState: (s) => states.push(s.state === 'error' ? `error: ${s.error}` : s.state),
    });
    await until(async () => e.tunnelHosts().includes(HOST) && (await servedBy(e)) === 'acme.example.test');
    expect(calls).toEqual(['failed', PRODUCTION]);
    expect(states[1]).toMatch(/^error: Could not get a certificate: DNS update failed Trying again in 1 s\.$/);
  }, 20_000);

  it('gives up after its retries until the session changes', async () => {
    edge = await startEdgeServer({ zone: ZONE, relayPublicKey: relayPublic, host: '::1' });
    let calls = 0;
    connector = startEdgeConnector({
      session: session(edge, PRODUCTION),
      dir: mkdtempSync(join(tmpdir(), 'sb-edge-certs-')),
      issue: async () => {
        calls += 1;
        throw new Error('CA down');
      },
      issueRetryMs: [50, 50],
      accept: serveNothing,
      onState: () => {},
    });
    await until(() => calls === 3);
    await new Promise((r) => setTimeout(r, 300));
    expect(calls).toBe(3);
  }, 20_000);
});
