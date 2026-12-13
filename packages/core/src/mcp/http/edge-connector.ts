import { createHash, X509Certificate } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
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
 * short-lived edge credential. It is cached per name and per CA (a staging
 * certificate is never served once the relay points at production), and
 * renewed at two thirds of its lifetime.
 */

export type EdgeConnectorState = {
  state: 'certificate' | 'connecting' | 'connected' | 'error';
  url: string;
  error?: string;
};

/** PEMs for a new certificate. `session()` is the latest session (its credential renews during a slow issuance). */
export type IssueEdgeCertificate = (
  session: () => EdgeSessionView,
  accountKeyPath: string,
  log: (line: string) => void,
) => Promise<{ key: string; cert: string }>;

export type EdgeConnectorOptions = {
  session: EdgeSessionView;
  /** Folder for the ACME account key and each name's key and certificate. */
  dir: string;
  /** A decrypted connection, and the client's address when the edge passed one. */
  accept: (socket: Duplex, clientAddress?: string) => void;
  onState: (state: EdgeConnectorState) => void;
  log?: (line: string) => void;
  /** Default: ACME DNS-01 through the relay. */
  issue?: IssueEdgeCertificate;
  /** Waits before each retry of a failed first issuance; then it stays failed until the session changes. */
  issueRetryMs?: readonly number[];
  /** Close a connection whose TLS handshake has not finished by then (default 10 s). */
  handshakeTimeoutMs?: number;
};

export type EdgeConnectorHandle = {
  /** A newer relay session: renew the tunnel's credential, or start over for a new name, CA, or edge. */
  update(next: EdgeSessionView): void;
  stop(): void;
};

/** setTimeout's ceiling (~24.8 days); a longer wait re-arms. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** Retry a failed renewal after this long (the current certificate still works). */
const RENEW_RETRY_MS = 60 * 60 * 1000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
/** Four retries over about 40 minutes: well inside the relay's 20 certificates an hour. */
const ISSUE_RETRY_MS = [30_000, 2 * 60_000, 8 * 60_000, 30 * 60_000];
/** Never renew more often than this, whatever the certificate says. */
const MIN_RENEW_WAIT_MS = 30_000;

type CertFiles = { key: string; cert: string; renewAt: number };

function certFiles(key: string, cert: string): CertFiles {
  const x509 = new X509Certificate(cert);
  const from = Date.parse(x509.validFrom);
  return { key, cert, renewAt: from + ((Date.parse(x509.validTo) - from) * 2) / 3 };
}

/** Where `session.host`'s certificate from `session.acmeDirectory` is kept. */
export function edgeCertDir(root: string, session: Pick<EdgeSessionView, 'host' | 'acmeDirectory'>): string {
  return join(root, session.host, createHash('sha256').update(session.acmeDirectory).digest('hex').slice(0, 12));
}

function loadCert(dir: string): CertFiles | null {
  try {
    return certFiles(readFileSync(join(dir, 'key.pem'), 'utf8'), readFileSync(join(dir, 'cert.pem'), 'utf8'));
  } catch {
    return null;
  }
}

async function relayTxt(session: EdgeSessionView, method: 'PUT' | 'DELETE', value?: string): Promise<void> {
  const res = await httpFetch(`${session.relayOrigin}/mcp-edge/acme-txt`, {
    method,
    // The DNS credential: the edge only ever sees the tunnel one, so it cannot publish a challenge.
    headers: { authorization: `Bearer ${session.dnsCredential}`, 'content-type': 'application/json' },
    body: value ? JSON.stringify({ value }) : undefined,
    // Route 53 takes up to ~a minute to publish a record everywhere; the relay waits for that.
    signal: AbortSignal.timeout(120_000),
  });
  if (!res.ok && method === 'PUT') {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(body?.error ?? `relay answered HTTP ${res.status}`);
  }
}

/** Issue a certificate for the session's name with ACME DNS-01 through the relay. */
export const issueEdgeCertificate: IssueEdgeCertificate = async (session, accountKeyPath, log) => {
  const acme = await import('acme-client');
  const first = session();
  const hadKey = existsSync(accountKeyPath);
  const accountKey = hadKey ? readFileSync(accountKeyPath) : await acme.crypto.createPrivateEcdsaKey('P-256');
  if (!hadKey) writePrivateFile(accountKeyPath, accountKey.toString());
  const client = new acme.Client({ directoryUrl: first.acmeDirectory, accountKey });
  // A renewal finds the account this key already has with this CA (its URL is not saved) instead of
  // registering again. A new key, or a CA that does not know it (acme-client keeps only the error's
  // text, so any refusal counts), registers; a network failure fails there with its own error.
  const existing = hadKey && (await client.createAccount({ onlyReturnExisting: true }).then(() => true, () => false));
  if (!existing) await client.createAccount({ termsOfServiceAgreed: true });
  const [key, csr] = await acme.crypto.createCsr({ commonName: first.host, altNames: [first.host] }, await acme.crypto.createPrivateEcdsaKey('P-256'));
  log(`requesting a certificate for ${first.host} from ${first.acmeDirectory}`);
  const cert = await client.auto({
    csr,
    challengePriority: ['dns-01'],
    // The relay writes the record; the CA checks it. This Mac's resolver may not see it yet.
    skipChallengeVerification: true,
    challengeCreateFn: async (_authz, _challenge, keyAuthorization) => relayTxt(session(), 'PUT', keyAuthorization),
    challengeRemoveFn: async () => relayTxt(session(), 'DELETE').catch(() => {}),
  });
  log(`certificate issued for ${first.host}`);
  return { key: key.toString(), cert };
};

export function startEdgeConnector(opts: EdgeConnectorOptions): EdgeConnectorHandle {
  const log = opts.log ?? (() => {});
  const issue = opts.issue ?? issueEdgeCertificate;
  const issueRetryMs = opts.issueRetryMs ?? ISSUE_RETRY_MS;
  let session = opts.session;
  /** Bumped on stop and on a new name/CA/edge, so work for the old one stops. */
  let generation = 0;
  let tunnel: TunnelHandle | null = null;
  let context: SecureContext | null = null;
  let renewTimer: NodeJS.Timeout | null = null;

  /** Use the saved certificate for this name and CA, or issue one when it is missing or due; then wake when it is due. */
  const ensureCert = async (gen: number): Promise<void> => {
    const dir = edgeCertDir(opts.dir, session);
    let files = loadCert(dir);
    if (!files || Date.now() >= files.renewAt) {
      if (!context) opts.onState({ state: 'certificate', url: session.mcpUrl });
      const issued = await issue(() => session, join(opts.dir, 'acme-account.pem'), log);
      if (gen !== generation) return;
      writePrivateFile(join(dir, 'key.pem'), issued.key);
      writePrivateFile(join(dir, 'cert.pem'), issued.cert);
      files = certFiles(issued.key, issued.cert);
    }
    context = createSecureContext({ key: files.key, cert: files.cert });
    scheduleRenewal(gen, files.renewAt - Date.now());
  };

  const scheduleRenewal = (gen: number, inMs: number) => {
    if (gen !== generation) return;
    if (renewTimer) clearTimeout(renewTimer);
    renewTimer = setTimeout(() => {
      void ensureCert(gen).catch((err) => {
        log(`certificate renewal failed: ${err instanceof Error ? err.message : String(err)}`);
        scheduleRenewal(gen, RENEW_RETRY_MS);
      });
    }, Math.min(Math.max(inMs, MIN_RENEW_WAIT_MS), MAX_TIMER_MS));
    renewTimer.unref();
  };

  const run = async (gen: number, attempt = 0) => {
    try {
      await ensureCert(gen);
    } catch (err) {
      if (gen !== generation) return;
      // A first issuance can fail on a DNS or CA hiccup: try again a few times, further apart each time.
      const wait = issueRetryMs[attempt];
      const why = err instanceof Error ? err.message : String(err);
      opts.onState({ state: 'error', url: session.mcpUrl, error: `Could not get a certificate: ${why}${wait === undefined ? '' : ` Trying again in ${Math.ceil(wait / 1000)} s.`}` });
      if (wait === undefined) return;
      renewTimer = setTimeout(() => void run(gen, attempt + 1), wait);
      renewTimer.unref();
      return;
    }
    if (gen !== generation) return;
    tunnel = connectEdgeTunnel({
      url: session.tunnelUrl,
      credential: () => session.credential,
      log,
      onState: (state, detail) => {
        if (gen !== generation) return;
        if (state === 'connected') opts.onState({ state: 'connected', url: session.mcpUrl });
        else opts.onState({ state: 'connecting', url: session.mcpUrl, ...(detail ? { error: detail } : {}) });
      },
      onStream: (raw, clientAddress) => {
        if (!context) return raw.destroy();
        const tls = new TLSSocket(raw, { isServer: true, secureContext: context, ALPNProtocols: ['http/1.1'] });
        // A client that never finishes the handshake would hold its edge stream (and an HTTP slot) forever.
        const deadline = setTimeout(() => tls.destroy(), opts.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS);
        tls.once('secure', () => clearTimeout(deadline));
        tls.once('close', () => clearTimeout(deadline));
        tls.on('error', () => raw.destroy());
        opts.accept(tls, clientAddress);
      },
    });
  };

  const stop = () => {
    generation += 1;
    if (renewTimer) clearTimeout(renewTimer);
    renewTimer = null;
    tunnel?.close();
    tunnel = null;
    context = null;
  };

  void run(generation);
  return {
    update: (next) => {
      const prev = session;
      session = next;
      if (next.host === prev.host && next.acmeDirectory === prev.acmeDirectory && next.tunnelUrl === prev.tunnelUrl) {
        tunnel?.renewCredential(next.credential);
        return;
      }
      log(`public address changed (${prev.host} → ${next.host}, ${prev.acmeDirectory} → ${next.acmeDirectory}); starting over`);
      stop();
      void run(generation);
    },
    stop,
  };
}
