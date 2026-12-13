import { X509Certificate } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createSecureContext, TLSSocket, type SecureContext } from 'node:tls';
import type { Duplex } from 'node:stream';
import { connectEdgeTunnel, type TunnelHandle } from '../../edge/tunnel-client.js';
import { httpFetch } from '../../http/fetch.js';
import { writePrivateFile } from '../../store/private-file.js';
import type { EdgeSessionView } from './connector-ipc.js';

/**
 * This Mac's public MCP address (Settings → Remote → Assistants → Public
 * address): a certificate for `m-….<zone>` whose key never leaves the Mac, and
 * the outbound tunnel to the edge. Each tunnel stream is a raw TLS connection;
 * TLS ends here, and the decrypted socket goes to the same HTTP server that
 * answers on loopback (`http-server.ts` `acceptConnection`).
 *
 * The certificate comes from ACME DNS-01: the relay publishes the
 * `_acme-challenge` TXT record for this Mac's name when the Mac shows its
 * short-lived edge credential. Renewed when under 30 days remain.
 */

export type EdgeConnectorState = {
  state: 'certificate' | 'connecting' | 'connected' | 'error';
  url: string;
  error?: string;
};

export type EdgeConnectorOptions = {
  /** The latest session from the parent (refreshed before its credential expires). */
  session: () => EdgeSessionView;
  /** Folder for the ACME account key and this host's key and certificate. */
  dir: string;
  accept: (socket: Duplex) => void;
  onState: (state: EdgeConnectorState) => void;
  log?: (line: string) => void;
};

const RENEW_BEFORE_MS = 30 * 24 * 60 * 60 * 1000;
/** setTimeout's ceiling (~24.8 days); a longer wait re-arms. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Retry a failed renewal after this long (the current certificate still works). */
const RENEW_RETRY_MS = 60 * 60 * 1000;

type CertFiles = { key: string; cert: string; notAfter: number };

const certFiles = (key: string, cert: string): CertFiles => ({ key, cert, notAfter: Date.parse(new X509Certificate(cert).validTo) });

function loadCert(dir: string): CertFiles | null {
  const keyPath = join(dir, 'key.pem');
  const certPath = join(dir, 'cert.pem');
  if (!existsSync(keyPath) || !existsSync(certPath)) return null;
  try {
    return certFiles(readFileSync(keyPath, 'utf8'), readFileSync(certPath, 'utf8'));
  } catch {
    return null;
  }
}

async function relayTxt(session: EdgeSessionView, method: 'PUT' | 'DELETE', value?: string): Promise<void> {
  const res = await httpFetch(`${session.relayOrigin}/mcp-edge/acme-txt`, {
    method,
    headers: { authorization: `Bearer ${session.credential}`, 'content-type': 'application/json' },
    body: value ? JSON.stringify({ value }) : undefined,
    // Route 53 takes up to ~a minute to publish a record everywhere; the relay waits for that.
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok && method === 'PUT') {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `relay answered HTTP ${res.status}`);
  }
}

/** Issue a certificate for `session.host` with ACME DNS-01 through the relay. */
async function issueEdgeCertificate(session: EdgeSessionView, dir: string, log: (line: string) => void): Promise<CertFiles> {
  const acme = await import('acme-client');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const accountPath = join(dir, '..', 'acme-account.pem');
  const hadAccount = existsSync(accountPath);
  const accountKey = hadAccount ? readFileSync(accountPath) : await acme.crypto.createPrivateEcdsaKey('P-256');
  if (!hadAccount) writePrivateFile(accountPath, accountKey.toString());
  const client = new acme.Client({ directoryUrl: session.acmeDirectory, accountKey });
  const [key, csr] = await acme.crypto.createCsr({ commonName: session.host, altNames: [session.host] }, await acme.crypto.createPrivateEcdsaKey('P-256'));
  log(`requesting a certificate for ${session.host}`);
  const cert = await client.auto({
    csr,
    termsOfServiceAgreed: true,
    challengePriority: ['dns-01'],
    // The relay writes the record; the CA checks it. This Mac's resolver may not see it yet.
    skipChallengeVerification: true,
    challengeCreateFn: async (_authz, _challenge, keyAuthorization) => relayTxt(session, 'PUT', keyAuthorization),
    challengeRemoveFn: async () => relayTxt(session, 'DELETE').catch(() => {}),
  });
  writePrivateFile(join(dir, 'key.pem'), key.toString());
  writePrivateFile(join(dir, 'cert.pem'), cert);
  log(`certificate issued for ${session.host}`);
  return certFiles(key.toString(), cert);
}

export type EdgeConnectorHandle = { stop(): void };

export function startEdgeConnector(opts: EdgeConnectorOptions): EdgeConnectorHandle {
  const log = opts.log ?? (() => {});
  let stopped = false;
  let tunnel: TunnelHandle | null = null;
  let context: SecureContext | null = null;
  let renewTimer: NodeJS.Timeout | null = null;
  const url = () => opts.session().mcpUrl;
  const hostDir = () => join(opts.dir, opts.session().host);

  /** Use the saved certificate, or issue one when it is missing or due; then wake when the next one is due. */
  const ensureCert = async (): Promise<void> => {
    let files = loadCert(hostDir());
    if (!files || files.notAfter - Date.now() < RENEW_BEFORE_MS) {
      if (!context) opts.onState({ state: 'certificate', url: url() });
      files = await issueEdgeCertificate(opts.session(), hostDir(), log);
    }
    context = createSecureContext({ key: files.key, cert: files.cert });
    scheduleRenewal(files.notAfter - RENEW_BEFORE_MS - Date.now());
  };

  const scheduleRenewal = (inMs: number) => {
    if (stopped) return;
    if (renewTimer) clearTimeout(renewTimer);
    renewTimer = setTimeout(() => {
      void ensureCert().catch((err) => {
        log(`certificate renewal failed: ${err instanceof Error ? err.message : String(err)}`);
        scheduleRenewal(RENEW_RETRY_MS);
      });
    }, Math.min(Math.max(inMs, 0), MAX_TIMER_MS));
    renewTimer.unref();
  };

  const run = async () => {
    try {
      await ensureCert();
    } catch (err) {
      if (!stopped) opts.onState({ state: 'error', url: url(), error: `Could not get a certificate: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }
    if (stopped) return;
    tunnel = connectEdgeTunnel({
      url: opts.session().tunnelUrl,
      credential: () => opts.session().credential,
      log,
      onState: (state, detail) => {
        if (stopped) return;
        if (state === 'connected') opts.onState({ state: 'connected', url: url() });
        else opts.onState({ state: 'connecting', url: url(), ...(detail ? { error: detail } : {}) });
      },
      onStream: (raw) => {
        if (!context) return raw.destroy();
        const tls = new TLSSocket(raw, { isServer: true, secureContext: context, ALPNProtocols: ['http/1.1'] });
        tls.on('error', () => raw.destroy());
        opts.accept(tls);
      },
    });
  };

  void run();
  return {
    stop: () => {
      stopped = true;
      if (renewTimer) clearTimeout(renewTimer);
      tunnel?.close();
    },
  };
}
