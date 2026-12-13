import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { connect, type TLSSocket } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { signEdgeCredential } from '../../edge/protocol.js';
import { startEdgeServer, type EdgeHandle } from '../../edge/server.js';
import type { EdgeSessionView } from './connector-ipc.js';
import { edgeCertDir, startEdgeConnector, type EdgeConnectorHandle, type IssueEdgeCertificate } from './edge-connector.js';

const ZONE = 'mac.localhost';
const HOST = `m-abcdefghjkmn.${ZONE}`;
const STAGING = 'https://acme-staging.example.test/directory';
const PRODUCTION = 'https://acme.example.test/directory';
const keys = generateKeyPairSync('ed25519');
const relayPrivate = keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const relayPublic = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

const hasOpenssl = (() => {
  try {
    execFileSync('openssl', ['version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

/** Stands in for ACME: a self-signed certificate whose O names the CA it came from. */
function fakeIssuer(calls: string[]): IssueEdgeCertificate {
  return async (session) => {
    const { host, acmeDirectory } = session();
    calls.push(acmeDirectory);
    const dir = mkdtempSync(join(tmpdir(), 'sb-edge-issue-'));
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '30',
      '-subj', `/CN=${host}/O=${new URL(acmeDirectory).hostname}`, '-addext', `subjectAltName=DNS:${host}`,
      '-keyout', join(dir, 'key.pem'), '-out', join(dir, 'cert.pem'),
    ], { stdio: 'ignore' });
    return { key: readFileSync(join(dir, 'key.pem'), 'utf8'), cert: readFileSync(join(dir, 'cert.pem'), 'utf8') };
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

async function until(pred: () => boolean | Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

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
});
